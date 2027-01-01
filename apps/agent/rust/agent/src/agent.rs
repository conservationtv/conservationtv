//! The agent, as a host starts and stops it (host.rs):
//!
//!   1. its identity, and the studio API signed as it;
//!   2. the services every runtime shares (`ctv_agent_core::Services`): the studio API, one metric reporter, the
//!      journal of what the agent does and says, and which relays answer;
//!   3. its system, converging each key's runtime to what the studio configuration says (system/);
//!   4. the agent API (api/), served over iroh (iroh/).
//!
//! Stopping undoes it in reverse.

use std::sync::Arc;

use conservationtv_studio_sdk::{Client, ClientConfig, DeviceIdentity, device_signature};
use ctv_agent_core::binaries::Downloads;
use ctv_agent_core::config::AgentConfig;
use ctv_agent_core::relays::RelayReach;
use ctv_agent_core::reporting::{Journal, LogTail, Reporter};
use ctv_agent_core::{Cancel, Ctx, Services};
use ctv_agent_discovery::Discovery;
use ctv_agent_output::spec::Renderer;
use serde_json::{Map, Value, json};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::api::{self, ApiState};
use crate::events::journal_system;
use crate::iroh::dial::AgentDialler;
use crate::iroh::peers::PeerList;
use crate::iroh::serve::{Serving, serve_over_iroh};
use crate::system::{AgentSystem, SystemContext, start_system};

/// A running agent.
pub struct Agent {
    ctx: Ctx,
    reporting_stop: Cancel,
    journalled: JoinHandle<()>,
    system: AgentSystem,
    dialler: AgentDialler,
    serving: Serving,
}

fn event_data(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

impl Agent {
    /// Start the runtimes and an iroh session, and serve on its endpoint. Resolves once requests are being accepted.
    /// `logs` is the tail the host logs into; `journal` is told the journal, so the agent's warnings and errors go to
    /// the studio API with its events, while it runs.
    pub async fn start(
        config: AgentConfig,
        logs: LogTail,
        journal: &watch::Sender<Option<Journal>>,
    ) -> anyhow::Result<Self> {
        tracing::info!(name = %config.name, "Starting the connector");
        let identity = DeviceIdentity::from_secret_key(config.secret_key);
        let studio = Client::new(
            ClientConfig::new(config.studio_url.clone())
                .with_auth(device_signature(identity.clone())),
        );
        // One reporter for every monitor, so the studio API is asked who the device is once.
        let reporter = Reporter::new(studio.clone());
        let journal_ = Journal::new(&reporter);
        let reach = RelayReach::new();
        let name = config.name.clone();
        let fallback_peers = config.peers.clone();
        let ctx: Ctx = Arc::new(Services {
            config,
            identity,
            studio: studio.clone(),
            reporter,
            journal: journal_.clone(),
            logs: logs.clone(),
            reach,
            downloads: Downloads::new(),
        });

        let reporting_stop = Cancel::new();
        ctx.reporter.start(&reporting_stop);
        journal.send_replace(Some(ctx.journal.clone()));
        ctx.journal
            .event("agent.started", event_data(json!({ "name": name })), None);

        let peers = PeerList::new(studio, fallback_peers);
        let dialler = AgentDialler::new();
        let context = SystemContext {
            ctx: ctx.clone(),
            peers: peers.clone(),
            dialler: dialler.clone(),
        };
        let system = start_system(&context)?;
        let journalled = journal_system(system.system.status(), ctx.journal.clone());

        let app = api::app(ApiState {
            system: system.system.clone(),
            logs,
            cameras: system.cameras.clone(),
            encoder: system.encoder.clone(),
            discovery: Arc::new(Discovery::new()),
            downloads: ctx.downloads.clone(),
            refresh: system.refresh.clone(),
        });
        match serve_over_iroh(&ctx, app, peers, &dialler).await {
            Ok(serving) => Ok(Self {
                ctx,
                reporting_stop,
                journalled,
                system,
                dialler,
                serving,
            }),
            Err(error) => {
                // Undo what started, as stopping would.
                dialler.detach();
                journalled.abort();
                system.stop().await;
                ctx.journal
                    .event("agent.stopped", event_data(json!({ "name": name })), None);
                ctx.reporter.stop().await;
                reporting_stop.cancel();
                journal.send_replace(None);
                Err(error)
            }
        }
    }

    /// Each key's live status, as `system.get` reports it: `{ key: { apply, runtime } }`.
    pub fn status(&self) -> watch::Receiver<Value> {
        self.system.system.status()
    }

    /// Which renderer draws the output's programme, as the `obs` key's spec last said: none until one has. It is kept
    /// once the key goes, so read it with the key's status.
    pub fn renderer(&self) -> watch::Receiver<Option<Renderer>> {
        self.system.renderer.clone()
    }

    /// Stop accepting, close connections and the endpoint, then stop the runtimes, leaving what they run running for
    /// the next start to take up.
    pub async fn stop(self, journal: &watch::Sender<Option<Journal>>) {
        self.dialler.detach();
        tokio::join!(self.system.withdraw(), self.serving.close());
        // What stopping the runtimes does to them isn't news: the agent stopping is.
        self.journalled.abort();
        self.system.stop().await;
        let name = self.ctx.config.name.clone();
        self.ctx
            .journal
            .event("agent.stopped", event_data(json!({ "name": name })), None);
        self.ctx.reporter.stop().await;
        self.reporting_stop.cancel();
        journal.send_replace(None);
    }
}
