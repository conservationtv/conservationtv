//! The agent the app runs, in process (the `ctv-agent` lib), configured from the app's settings rather than the
//! environment. Starting and stopping are done one at a time, in order, so a stop asked for while the agent starts
//! waits for the start to settle and then stops what it started.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ctv_agent::{Host, KeyApply, RunningAgent, key_applies};
use ctv_agent_core::config::{AgentConfig, NativeVideoCodec, ObsConnection};
use parking_lot::Mutex;
use serde::Serialize;
use tokio::task::JoinHandle;

use crate::store::{OBS_PORT, Settings, Store};

/// How long stopping waits for the agent before stopping what it runs anyway: the runner's SHUTDOWN_DELAY_MS.
pub const STOP_DEADLINE: Duration = Duration::from_secs(10);

/// vignette's native runtime, for an output it draws, until the agent downloads a release of it: the app's
/// `AGENT_VIGNETTE_NATIVE`, or the runtime bundled into the app's `Contents/Helpers` (`pnpm build:native`, from the CI
/// build in `target/vignette-native`).
fn vignette_native() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("AGENT_VIGNETTE_NATIVE").filter(|path| !path.is_empty()) {
        return Some(PathBuf::from(path));
    }
    let executable = std::env::current_exe().ok()?;
    let contents = executable.parent()?.parent()?;
    let bundled = contents.join("Helpers/vignette-native.app/Contents/MacOS/vignette-native");
    bundled.is_file().then_some(bundled)
}

/// The keys every agent has whatever the studio asks of it: its machine's sampling, who it serves, and what the relays
/// carry. An agent with only these has no work.
const BASIC_KEYS: [&str; 3] = ["machine", "peers", "relayTraffic"];

/// The agent at a glance, as the window shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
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
}

pub struct Runner {
    host: Host,
    store: Store,
    /// Called on every change, to tell the window.
    changed: Box<dyn Fn() + Send + Sync>,
    running: tokio::sync::Mutex<Option<(RunningAgent, JoinHandle<()>)>>,
    now: Mutex<Now>,
}

impl Runner {
    pub fn new(host: Host, store: Store, changed: impl Fn() + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            host,
            store,
            changed: Box::new(changed),
            running: tokio::sync::Mutex::new(None),
            now: Mutex::new(Now {
                state: State::Stopped,
                keys: Vec::new(),
                error: None,
            }),
        })
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    /// The agent's status, and the first error when it is failing.
    pub fn status(&self) -> (Status, Option<String>) {
        let now = self.now.lock();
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

    /// Change where the agent is, telling the window when its status changes.
    fn update(&self, change: impl FnOnce(&mut Now)) {
        let before = self.status();
        change(&mut self.now.lock());
        if self.status() != before {
            (self.changed)();
        }
    }

    /// Start the agent the app is set up as, unless it already runs. A failure is shown, not returned.
    pub async fn start(self: &Arc<Self>) {
        let mut running = self.running.lock().await;
        if running.is_some() {
            return;
        }
        let Some(settings) = self.store.settings() else {
            return;
        };
        self.update(|now| {
            now.state = State::Starting;
            now.error = None;
        });
        let started = match self.config(&settings) {
            Ok(config) => self.host.start(config).await,
            Err(error) => Err(error),
        };
        match started {
            Ok(agent) => {
                let watching = self.watch(&agent);
                *running = Some((agent, watching));
                self.update(|now| now.state = State::Running);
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

    /// Follow each change of the agent's keys.
    fn watch(self: &Arc<Self>, agent: &RunningAgent) -> JoinHandle<()> {
        let mut status = agent.status();
        let runner = self.clone();
        tokio::spawn(async move {
            loop {
                let keys = key_applies(&status.borrow_and_update());
                runner.update(|now| now.keys = keys);
                if status.changed().await.is_err() {
                    return;
                }
            }
        })
    }
}
