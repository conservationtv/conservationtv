//! The publishers of pushed paths (no source: a pushed stream's ingest, docs/shows.md), each run by the agent itself,
//! as its own child, while someone publishes to its path. A camera's publisher can be MediaMTX's own, on a path of its
//! own (builders.rs), because that path is nobody else's. A pushed path is the encoder's: MediaMTX closes and makes it
//! again, cutting off its publisher and every reader, for most changes to its settings, such as a command for a
//! publisher coming or going. So nothing about a pushed path's publisher is in that path's config but a hook
//! (`runOnAvailable`) whose text never changes, the hold launcher (`ctv_mediamtx::hold`), telling the agent the path is
//! published for as long as it is:
//!
//! ```text
//!   encoder publishes <id>/live  ─▶  MediaMTX runs the hold launcher, which holds a request to the agent open
//!                                      ▼
//!   the agent runs  moq import --broadcast <name> --report rtsp --connect rtsp://…/_publish/<exposure>/<id>/live
//!                   (MOQ_RELAYS_SOCKET, MOQ_STATUS_SOCKET, MOQ_SOCKET_SECRET: its sockets, moq_cli::sockets),
//!                   reading the path of its own that pulls <id>/live (builders.rs)
//! ```
//!
//! and stops it once the request closes, as MediaMTX stops the launcher when the encoder goes. A renewed token reaches
//! it on its relays socket, in band, and restarts nothing; a publisher otherwise changed restarts the CLI alone.
//!
//! A replaced stream key changes no config either: keys are checked by the agent's answers (auth.rs), which refuse the
//! old key from the next configuration on, while an encoder already publishing with it carries on until it reconnects.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Duration;

use ctv_agent_core::Cancel;
use ctv_agent_core::binaries::manifests::moq_sockets_env;
use ctv_agent_core::process::{AttachedProcess, ProcessDefinition, Run};
use ctv_mediamtx::PathHolds;
use ctv_mediamtx::hold::Release;
use futures_util::FutureExt as _;
use parking_lot::Mutex;
use sha2::{Digest as _, Sha256};

use crate::builders::{publisher_args, publisher_sockets};
use crate::listening::{GatewayListening, MediamtxReach};
use crate::spec::MoqPublisher;
use ctv_agent_core::moq_cli::MoqSockets;
use ctv_agent_core::redact::{Redactor, credentialed_urls};

/// How long a publisher may take to start.
const START_TIMEOUT: Duration = Duration::from_secs(30);

/// How long asking MediaMTX whether a path is published may take.
const PROBE_TIMEOUT: Duration = Duration::from_secs(1);

/// What the publishers are run with: the moq CLI, and the sockets the agent hosts for them.
#[derive(Clone)]
pub struct Publishing {
    pub moq: PathBuf,
    pub sockets: Arc<MoqSockets>,
}

/// A run's key: what it runs, so a changed one is a new process, which a renewed token, not in it, never is.
pub(crate) fn key_of(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(serde_json::to_string(parts).unwrap_or_default().as_bytes());
    hex::encode(hasher.finalize())
}

/// What an exposure's process is to do, as its state says when its turn comes.
pub(crate) enum Wanted {
    /// Run `run`, giving up after `within`; a failure is logged as `failed`.
    Run {
        process: Arc<AttachedProcess>,
        run: Run,
        within: Duration,
        failed: String,
    },
    /// Stop, then `forget` it (which checks it is still unwanted).
    Stop {
        process: Arc<AttachedProcess>,
        forget: Box<dyn FnOnce() + Send>,
    },
    Nothing,
}

/// One exposure's process brought to what `wanted` says, in turn with every other change to it: `wanted` is read once
/// the changes before have settled, so however the tasks interleave, the last to run does what the state wants now.
/// (A hold and its release each spawning their own start or stop could otherwise settle in either order, and leave a
/// publisher stopped while wanted.)
pub(crate) fn reconcile(
    turn: Arc<tokio::sync::Mutex<()>>,
    wanted: impl FnOnce() -> Wanted + Send + 'static,
) {
    tokio::spawn(async move {
        let _turn = turn.lock_owned().await;
        match wanted() {
            Wanted::Run {
                process,
                run,
                within,
                failed,
            } => {
                let cancel = Cancel::new();
                let timer = {
                    let cancel = cancel.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(within).await;
                        cancel.cancel();
                    })
                };
                if let Err(error) = process.ensure(run, cancel).await {
                    tracing::error!("{failed}: {error:#}");
                }
                timer.abort();
            }
            Wanted::Stop { process, forget } => {
                process.stop().await;
                forget();
            }
            Wanted::Nothing => {}
        }
    });
}

/// The turn changes to `exposure_id`'s process take, in `turns`.
pub(crate) fn turn_of(
    turns: &mut HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    exposure_id: &str,
) -> Arc<tokio::sync::Mutex<()>> {
    turns.entry(exposure_id.to_owned()).or_default().clone()
}

/// The process's run, as its publisher and the moq CLI say, with the exposure's sockets: a changed one is a new
/// process, which a renewed token never makes, as it is not in the run.
fn run_of(publisher: &MoqPublisher, publishing: &Publishing, reach: &MediamtxReach) -> Run {
    let args = publisher_args(publisher, reach);
    let sockets = publisher_sockets(&publishing.sockets, &publisher.exposure_id);
    let moq = publishing.moq.to_string_lossy().into_owned();
    let mut parts = vec![moq.as_str()];
    parts.extend(args.iter().map(String::as_str));
    parts.extend([sockets.relays.as_str(), sockets.status.as_str()]);
    let key = key_of(&parts);
    let mut run = Run::new(key, &publishing.moq, args);
    run.env = vec![("NO_COLOR".to_owned(), "1".to_owned())];
    run.env
        .extend(moq_sockets_env(&sockets, publishing.sockets.secret()));
    // Its log says nothing of what admits it: its token, or its URL where that carries it.
    let redactor = Redactor::new();
    let urls = credentialed_urls([(publisher.connect.as_str(), publisher.token.as_deref())]);
    redactor.set(&urls, &publisher.token.iter().cloned().collect::<Vec<_>>());
    run.redact = Some(redactor.as_redact());
    run
}

#[derive(Default)]
struct State {
    /// The publishers wanted, by the path each reads.
    wanted: HashMap<String, MoqPublisher>,
    publishing: Option<Publishing>,
    /// How many hold each path now: MediaMTX may start a launcher before the last one's request has closed.
    published: HashMap<String, usize>,
    /// Each exposure's process, kept while it is wanted or still stopping: one for an exposure is only ever made once
    /// the last for it has gone, as they share its folder and pidfile.
    processes: HashMap<String, Arc<AttachedProcess>>,
    /// The turn each exposure's changes take ([`reconcile`]).
    turns: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
}

impl State {
    /// Whether the exposure's publisher is wanted to run now.
    fn wants(&self, exposure_id: &str) -> bool {
        self.publishing.is_some()
            && self.wanted.iter().any(|(path, publisher)| {
                publisher.exposure_id == exposure_id && self.published.contains_key(path)
            })
    }
}

struct Inner {
    directory: PathBuf,
    /// Where MediaMTX's servers are reached on this machine now, asked as each publisher starts: MediaMTX may have
    /// been started again on other ports, which ends every publish there anyway.
    listening: GatewayListening,
    state: Mutex<State>,
}

/// Each pushed path's publisher, run while its path is published. [`PushedPublishers::set`] says which there are;
/// MediaMTX says, through the hold server, which paths are published.
pub struct PushedPublishers {
    inner: Arc<Inner>,
    holds: PathHolds,
}

impl PushedPublishers {
    pub fn new(directory: impl Into<PathBuf>, listening: GatewayListening) -> Self {
        let inner = Arc::new(Inner {
            directory: directory.into(),
            listening,
            state: Mutex::new(State::default()),
        });
        let weak: Weak<Inner> = Arc::downgrade(&inner);
        let holds = PathHolds::new(Arc::new(move |path: &str, _end| {
            let inner = weak.upgrade()?;
            Some(Inner::held(&inner, path))
        }));
        Self { inner, holds }
    }

    /// The hook every pushed path runs (`runOnAvailable`): `launcher` (the agent's executable) as a hold launcher. The
    /// same until [`Self::close`], which comes with MediaMTX's stop.
    pub async fn command(&self, launcher: &Path) -> anyhow::Result<String> {
        self.holds.command(launcher).await
    }

    /// Run these publishers while their paths are published, and no other.
    pub fn set(&self, publishing: Option<Publishing>, publishers: &[MoqPublisher]) {
        {
            let mut state = self.inner.state.lock();
            state.wanted = match &publishing {
                Some(_) => publishers
                    .iter()
                    .map(|publisher| (publisher.path.clone(), publisher.clone()))
                    .collect(),
                None => HashMap::new(),
            };
            state.publishing = publishing;
        }
        Inner::sync(&self.inner);
    }

    /// Stop every publisher, and stop listening.
    pub async fn close(&self) {
        self.set(None, &[]);
        let processes: Vec<_> = self
            .inner
            .state
            .lock()
            .processes
            .values()
            .cloned()
            .collect();
        futures_util::future::join_all(processes.iter().map(|process| process.stop())).await;
        self.holds.close().await;
    }

    pub async fn dispose(&self) {
        self.holds.dispose();
        let processes: Vec<_> = self
            .inner
            .state
            .lock()
            .processes
            .drain()
            .map(|(_, process)| process)
            .collect();
        for process in processes {
            process.dispose().await;
        }
    }
}

impl Inner {
    fn held(this: &Arc<Self>, path: &str) -> Release {
        *this
            .state
            .lock()
            .published
            .entry(path.to_owned())
            .or_default() += 1;
        Self::sync(this);
        let weak = Arc::downgrade(this);
        let path = path.to_owned();
        Box::new(move || {
            let Some(this) = weak.upgrade() else { return };
            {
                let mut state = this.state.lock();
                let holding = state
                    .published
                    .get(&path)
                    .copied()
                    .unwrap_or(1)
                    .saturating_sub(1);
                if holding > 0 {
                    state.published.insert(path, holding);
                } else {
                    state.published.remove(&path);
                }
            }
            Self::sync(&this);
        })
    }

    /// Each exposure's process running what it is wanted to while its path is published, and stopped otherwise.
    fn sync(this: &Arc<Self>) {
        let mut state = this.state.lock();
        let mut exposures: Vec<String> = state.processes.keys().cloned().collect();
        if state.publishing.is_some() {
            let published: Vec<String> = state
                .wanted
                .iter()
                .filter(|(path, _)| state.published.contains_key(*path))
                .map(|(_, publisher)| publisher.exposure_id.clone())
                .collect();
            for exposure_id in published {
                if !state.processes.contains_key(&exposure_id) {
                    let process = Arc::new(Self::attached(this, &exposure_id));
                    state.processes.insert(exposure_id.clone(), process);
                    exposures.push(exposure_id);
                }
            }
        }
        for exposure_id in exposures {
            let turn = turn_of(&mut state.turns, &exposure_id);
            let weak = Arc::downgrade(this);
            reconcile(turn, move || Self::wanted(&weak, exposure_id));
        }
    }

    /// What the exposure's process is to do now: run while its path is published, else stop, and be forgotten once
    /// stopped unless it is wanted again meanwhile (then it runs again, after the stop).
    fn wanted(weak: &std::sync::Weak<Self>, exposure_id: String) -> Wanted {
        let Some(this) = weak.upgrade() else {
            return Wanted::Nothing;
        };
        let reach = this.listening.reach();
        let state = this.state.lock();
        let Some(process) = state.processes.get(&exposure_id).cloned() else {
            return Wanted::Nothing;
        };
        let run = state.publishing.as_ref().and_then(|publishing| {
            state
                .wanted
                .iter()
                .find(|(path, publisher)| {
                    publisher.exposure_id == exposure_id && state.published.contains_key(*path)
                })
                .map(|(_, publisher)| run_of(publisher, publishing, &reach))
        });
        if let Some(run) = run {
            let failed = format!("Publishing {exposure_id} from its pushed path failed");
            return Wanted::Run {
                process,
                run,
                within: START_TIMEOUT,
                failed,
            };
        }
        let (weak, stopped) = (weak.clone(), process.clone());
        let forget = Box::new(move || {
            let Some(this) = weak.upgrade() else { return };
            let mut state = this.state.lock();
            let same = state
                .processes
                .get(&exposure_id)
                .is_some_and(|kept| Arc::ptr_eq(kept, &stopped));
            if same && !state.wants(&exposure_id) {
                state.processes.remove(&exposure_id);
            }
        });
        Wanted::Stop { process, forget }
    }

    /// The exposure's process: answering while its path is available, which it always is as the CLI starts, so a stale
    /// pidfile's pid is only taken for one while its path is published.
    fn attached(this: &Arc<Self>, exposure_id: &str) -> AttachedProcess {
        let weak = Arc::downgrade(this);
        let exposure = exposure_id.to_owned();
        let probe = Arc::new(move || {
            let weak = weak.clone();
            let exposure = exposure.clone();
            async move {
                let Some(this) = weak.upgrade() else {
                    return false;
                };
                let path = {
                    let state = this.state.lock();
                    state
                        .wanted
                        .values()
                        .find(|publisher| publisher.exposure_id == exposure)
                        .map(|p| p.path.clone())
                };
                let Some(path) = path else { return false };
                let api = this.listening.api();
                api.path_available(&path, PROBE_TIMEOUT)
                    .await
                    .unwrap_or(false)
            }
            .boxed()
        });
        AttachedProcess::new(
            this.directory.join(exposure_id),
            ProcessDefinition::new("moq", probe),
        )
    }
}
