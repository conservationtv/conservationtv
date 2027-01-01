//! What a host of the agent uses (lib.rs): the subcommands its executable runs as, starting and stopping an agent, and
//! what the agent says while it runs.

use std::process::ExitCode;
use std::time::Duration;

use ctv_agent_core::config::AgentConfig;
use ctv_agent_core::process;
use ctv_agent_core::reporting::{self, Journal, LogTail};
use serde::Serialize;
use serde_json::Value;
use tokio::sync::watch;

use crate::Renderer;
use crate::agent::Agent;
use crate::seed;

/// What is logged without `RUST_LOG`: the agent's own info and above, and only warnings from what it builds on.
pub const DEFAULT_LOG_FILTER: &str = "warn,ctv=info";

/// How long the processes still running at the end are given to stop before they are killed.
const CHILD_STOP_GRACE: Duration = Duration::from_secs(3);

/// What `main` does first, in any executable that hosts the agent: runs the subcommand the process was started as, if
/// it was, to its exit code; otherwise prepares the process to run the agent, and returns `None`.
///
/// - `<exe> mediamtx-hold <port> <secret>` is MediaMTX's hold launcher (`ctv_mediamtx::hold`), which MediaMTX runs
///   from the agent's own executable, whatever that is: it never returns.
/// - `<exe> seed <lite|publisher|heavy> <directory>` fills a binary cache (seed.rs).
/// - `<exe> native-source`, or `<exe>` started by vignette's native runtime as its `--source`, is the `ctv-stream`
///   source plugin (`ctv_agent_output::native::source`): it serves the runtime on stdio until it is let go.
pub fn prelude() -> Option<ExitCode> {
    // Before anything that may make a TLS client: every TLS stack the agent links (reqwest's, iroh's, moq-tokio's,
    // vignette's) runs on rustls' process default, which is ring; aws-lc-rs is not linked, so builds need no C cross
    // toolchain. reqwest panics on building a client with none installed (its `rustls-no-provider`).
    let _ = rustls::crypto::ring::default_provider().install_default();
    let arguments: Vec<String> = std::env::args().collect();
    if arguments.get(1).map(String::as_str) == Some(ctv_mediamtx::hold::LAUNCHER_COMMAND) {
        ctv_mediamtx::hold::run_launcher(&arguments[2..]);
    }
    // vignette's native runtime starts its `ctv-stream` plugin as this executable, saying so in its environment.
    if ctv_agent_output::native::source::requested(&arguments) {
        return Some(ctv_agent_output::native::source::run());
    }
    if arguments.get(1).map(String::as_str) == Some(seed::COMMAND) {
        return Some(seed::run(&arguments[2..]));
    }
    None
}

/// A process's host of the agent: the log tail every line goes to, and the journal the agent's warnings and errors go
/// to the studio API through while one runs. One per process, since tracing's subscriber is: a clone shares it.
#[derive(Clone)]
pub struct Host {
    logs: LogTail,
    journal: watch::Sender<Option<Journal>>,
}

impl Host {
    /// A host, and the agent's tracing layer: install it on the registry, filtered as the host's own output is, beside
    /// the host's own layers. It feeds the log tail, and the studio the running agent's warnings and errors.
    pub fn new() -> (
        Self,
        impl tracing_subscriber::Layer<tracing_subscriber::Registry> + Send + Sync,
    ) {
        let logs = LogTail::new();
        let (journal, journal_rx) = watch::channel(None);
        let layer = reporting::layer(logs.clone(), journal_rx);
        (Self { logs, journal }, layer)
    }

    /// The latest log lines (the last 1000), and each new one.
    pub fn logs(&self) -> &LogTail {
        &self.logs
    }

    /// Start an agent. Resolves once it serves. Processes may be started again, if an agent was stopped before.
    pub async fn start(&self, config: AgentConfig) -> anyhow::Result<RunningAgent> {
        process::end_shutdown();
        let agent = Agent::start(config, self.logs.clone(), &self.journal).await?;
        Ok(RunningAgent {
            agent,
            journal: self.journal.clone(),
        })
    }
}

/// An agent a [`Host`] started.
pub struct RunningAgent {
    agent: Agent,
    journal: watch::Sender<Option<Journal>>,
}

impl RunningAgent {
    /// Each key's live status, as `system.get` reports it: `{ key: { apply, runtime } }`. [`key_applies`] reads it.
    pub fn status(&self) -> watch::Receiver<Value> {
        self.agent.status()
    }

    /// Which renderer draws the output's programme, as the `obs` key's spec last said: none until one has. Kept once
    /// the key goes, so read it with the key's [`Self::status`].
    pub fn renderer(&self) -> watch::Receiver<Option<Renderer>> {
        self.agent.renderer()
    }

    /// Stop the agent: from now on no process is started, and each key's runtime stops what it runs. A host gives it a
    /// deadline, then [`stop_processes`] either way.
    pub async fn stop(self) {
        process::begin_shutdown();
        self.agent.stop(&self.journal).await;
    }

    /// [`Self::stop`], giving up after `deadline`, then [`stop_processes`]: whether it stopped in time.
    pub async fn stop_within(self, deadline: Duration) -> bool {
        let stopped = tokio::time::timeout(deadline, self.stop()).await.is_ok();
        if !stopped {
            tracing::warn!(
                seconds = deadline.as_secs_f64(),
                "The connector did not stop in time"
            );
        }
        stop_processes().await;
        stopped
    }
}

/// Whatever a runtime didn't get to stop: lets it stop (MediaMTX then stops its hooks), and kills it if it doesn't go,
/// rather than leaving it running or to a SIGKILL. Nothing, once the agent stopped in time.
pub async fn stop_processes() {
    process::stop_all(CHILD_STOP_GRACE).await;
}

/// Whether a key has taken its latest spec, as a host shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct KeyApply {
    pub key: String,
    /// `applying`, `applied` or `failed`.
    pub state: String,
    /// Why not, when `failed`.
    pub error: Option<String>,
}

/// The keys the studio has asked for, from [`RunningAgent::status`]: a key finalised (applied with no revision) is one
/// it has not, and is left out.
pub fn key_applies(status: &Value) -> Vec<KeyApply> {
    let Value::Object(keys) = status else {
        return Vec::new();
    };
    keys.iter()
        .filter_map(|(key, value)| {
            let apply = &value["apply"];
            let state = apply["state"].as_str()?.to_owned();
            if state == "applied" && apply["revision"].is_null() {
                return None;
            }
            let error = (state == "failed")
                .then(|| apply["error"].as_str().map(str::to_owned))
                .flatten();
            Some(KeyApply {
                key: key.clone(),
                state,
                error,
            })
        })
        .collect()
}
