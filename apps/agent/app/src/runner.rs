//! The agent the app runs, in process (the `ctv-agent` lib), configured from the app's settings rather than the
//! environment. Starting and stopping are done one at a time, in order, so a stop asked for while the agent starts
//! waits for the start to settle and then stops what it started.
//!
//! The desktop app runs one, unless the agent runs as a service (its service.rs), where the service runs it instead.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ctv_agent::{Host, KeyApply, Renderer, RunningAgent, key_applies};
use ctv_agent_core::config::{AgentConfig, NativeVideoCodec, ObsConnection};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::store::{OBS_PORT, Settings, Store};

/// How long stopping waits for the agent before stopping what it runs anyway: the runner's SHUTDOWN_DELAY_MS.
pub const STOP_DEADLINE: Duration = Duration::from_secs(10);

/// An explicit runtime, if one is given. Without it, the agent installs the pinned release when a native output first
/// needs it.
fn vignette_native() -> Option<PathBuf> {
    std::env::var_os("AGENT_VIGNETTE_NATIVE")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

/// The keys every agent has whatever the studio asks of it: its machine's sampling, who it serves, and what the relays
/// carry. An agent with only these has no work.
const BASIC_KEYS: [&str; 3] = ["machine", "peers", "relayTraffic"];

/// The key of the output, whose spec says which renderer draws its programme.
const OUTPUT_KEY: &str = "obs";

/// The agent at a glance, as the window shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    /// Running, with work from the studio, all of it applied.
    Running,
    /// Running, with nothing to do beyond the basics.
    Idle,
    /// It failed to start, or a key failed to apply.
    Failing,
    /// Starting, stopping, or applying a key.
    Loading,
}

/// The agent at a glance, whichever process runs it: what the window shows, and what the service tells it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub status: Status,
    /// The first error, when failing.
    pub detail: Option<String>,
    /// Whether OBS draws an output's programme, so OBS's WebSocket server is to be set up for the agent to reach.
    pub obs: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Stopped,
    Starting,
    Running,
    Stopping,
}

/// Where the agent is, and what it is doing.
struct Now {
    state: State,
    /// The keys the studio has asked for, and whether each has taken its latest spec.
    keys: Vec<KeyApply>,
    /// Why the agent last failed to start.
    error: Option<String>,
    /// Which renderer draws the output's programme, as the `obs` key's spec last said.
    renderer: Option<Renderer>,
}

pub struct Runner {
    host: Host,
    store: Store,
    /// The agent to run, given by whoever hosts the app, rather than the one the app is set up as.
    given: Option<AgentConfig>,
    /// Called on every change, to tell the window.
    changed: Box<dyn Fn() + Send + Sync>,
    /// The latest snapshot, for whoever follows it (the service's control socket).
    snapshot: watch::Sender<Snapshot>,
    running: tokio::sync::Mutex<Option<(RunningAgent, JoinHandle<()>)>>,
    now: Mutex<Now>,
}

impl Runner {
    pub fn new(
        host: Host,
        store: Store,
        given: Option<AgentConfig>,
        changed: impl Fn() + Send + Sync + 'static,
    ) -> Arc<Self> {
        let now = Now {
            state: State::Stopped,
            keys: Vec::new(),
            error: None,
            renderer: None,
        };
        Arc::new(Self {
            host,
            store,
            given,
            changed: Box::new(changed),
            snapshot: watch::Sender::new(snapshot_of(&now)),
            running: tokio::sync::Mutex::new(None),
            now: Mutex::new(now),
        })
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    /// The agent given, if one is.
    pub fn given(&self) -> Option<&AgentConfig> {
        self.given.as_ref()
    }

    /// The name of the agent there is to run, if there is one.
    pub fn name(&self) -> Option<String> {
        match &self.given {
            Some(given) => Some(given.name.clone()),
            None => self.store.settings().map(|settings| settings.name),
        }
    }

    /// Whether there is an agent to run.
    pub fn is_set_up(&self) -> bool {
        self.name().is_some()
    }

    /// The agent at a glance.
    pub fn snapshot(&self) -> Snapshot {
        self.snapshot.borrow().clone()
    }

    /// Each snapshot, as it changes.
    pub fn subscribe(&self) -> watch::Receiver<Snapshot> {
        self.snapshot.subscribe()
    }

    /// Change where the agent is, telling the window when its status changes.
    fn update(&self, change: impl FnOnce(&mut Now)) {
        let snapshot = {
            let mut now = self.now.lock();
            change(&mut now);
            snapshot_of(&now)
        };
        if self.snapshot.send_if_modified(|kept| {
            let different = *kept != snapshot;
            *kept = snapshot;
            different
        }) {
            (self.changed)();
        }
    }

    /// Start the agent the app is set up as, unless it already runs: whether it runs. A failure is shown, not
    /// returned.
    pub async fn start(self: &Arc<Self>) -> bool {
        let mut running = self.running.lock().await;
        if running.is_some() {
            return true;
        }
        let config = match &self.given {
            Some(given) => Ok(given.clone()),
            None => match self.store.settings() {
                Some(settings) => self.config(&settings),
                None => return false,
            },
        };
        self.update(|now| {
            now.state = State::Starting;
            now.error = None;
        });
        let started = match config {
            Ok(config) => self.host.start(config).await,
            Err(error) => Err(error),
        };
        match started {
            Ok(agent) => {
                let watching = self.watch(&agent);
                *running = Some((agent, watching));
                self.update(|now| now.state = State::Running);
                true
            }
            Err(error) => {
                let error = format!("{error:#}");
                tracing::error!(%error, "The agent could not start");
                // Whatever it started before failing.
                ctv_agent::stop_processes().await;
                self.update(|now| {
                    now.state = State::Stopped;
                    now.keys.clear();
                    now.error = Some(error);
                });
                false
            }
        }
    }

    /// Stop the agent, once whatever is under way has settled: within [`STOP_DEADLINE`], then whatever it runs.
    pub async fn stop(&self) {
        let mut running = self.running.lock().await;
        let Some((agent, watching)) = running.take() else {
            // Forgetting an agent that failed to start: its error goes with it.
            self.update(|now| now.error = None);
            return;
        };
        self.update(|now| now.state = State::Stopping);
        tracing::info!("Stopping the agent");
        agent.stop_within(STOP_DEADLINE).await;
        watching.abort();
        self.update(|now| {
            now.state = State::Stopped;
            now.keys.clear();
            now.renderer = None;
        });
    }

    fn config(&self, settings: &Settings) -> anyhow::Result<AgentConfig> {
        let secret_key = self.store.agent_key(&settings.id)?;
        let directory = self.store.agent_directory(&settings.id);
        std::fs::create_dir_all(&directory)?;
        Ok(AgentConfig {
            name: settings.name.clone(),
            directory,
            binary_cache: None,
            secret_key,
            studio_url: settings.api_url.clone(),
            peers: None,
            mediamtx_ports: None,
            moq: None,
            vignette_native: vignette_native(),
            native_video_codec: NativeVideoCodec::from_env()?,
            obs: ObsConnection {
                url: format!("ws://127.0.0.1:{OBS_PORT}"),
                password: Some(self.store.obs_password(&settings.id)?),
            },
        })
    }

    /// Follow each change of the agent's keys, and of what draws its output.
    fn watch(self: &Arc<Self>, agent: &RunningAgent) -> JoinHandle<()> {
        let mut status = agent.status();
        let mut renderer = agent.renderer();
        let runner = self.clone();
        tokio::spawn(async move {
            loop {
                let keys = key_applies(&status.borrow_and_update());
                let drawing = *renderer.borrow_and_update();
                runner.update(|now| {
                    now.keys = keys;
                    now.renderer = drawing;
                });
                let changed = tokio::select! {
                    changed = status.changed() => changed,
                    changed = renderer.changed() => changed,
                };
                if changed.is_err() {
                    return;
                }
            }
        })
    }
}

/// The agent at a glance, from where it is.
fn snapshot_of(now: &Now) -> Snapshot {
    let (status, detail) = status_of(now);
    // OBS's details matter while the agent has an output, drawn by OBS: not for one drawn natively, nor before the
    // output's spec has said which.
    let obs = now.state == State::Running
        && now.renderer == Some(Renderer::Obs)
        && now.keys.iter().any(|key| key.key == OUTPUT_KEY);
    Snapshot {
        status,
        detail,
        obs,
    }
}

/// The agent's status, and the first error when it is failing.
fn status_of(now: &Now) -> (Status, Option<String>) {
    match now.state {
        // Before it first starts, as well as between a stop and a start.
        State::Stopped => match &now.error {
            Some(error) => (Status::Failing, Some(error.clone())),
            None => (Status::Loading, None),
        },
        State::Starting | State::Stopping => (Status::Loading, None),
        State::Running => {
            if let Some(failed) = now.keys.iter().find(|key| key.state == "failed") {
                let error = failed.error.as_deref().unwrap_or("it failed");
                return (Status::Failing, Some(format!("{}: {error}", failed.key)));
            }
            if now.keys.iter().any(|key| key.state != "applied") {
                return (Status::Loading, None);
            }
            let working = now
                .keys
                .iter()
                .any(|key| !BASIC_KEYS.contains(&key.key.as_str()));
            (
                if working {
                    Status::Running
                } else {
                    Status::Idle
                },
                None,
            )
        }
    }
}
