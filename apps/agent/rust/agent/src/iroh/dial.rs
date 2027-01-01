//! Calling another agent of the organisation, as HTTP over iroh, from the agent's own endpoint: the one it serves on,
//! so the other agent sees this agent's endpoint ID as the request's peer, and admits it as one of its peers. Every
//! device is on the same relay, so another agent is found at its endpoint ID there, with no address lookup.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context as _;
use conservationtv_agent_sdk::{Client, ClientConfig};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayUrl};
use parking_lot::Mutex;
use tokio::sync::OnceCell;

/// How long another agent gets to answer a dial: one that is off never refuses, it just isn't there.
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// Dials the organisation's other agents, once the agent's endpoint is up, keeping a connection to each.
#[derive(Clone, Default)]
pub struct AgentDialler {
    inner: Arc<Mutex<State>>,
}

#[derive(Default)]
struct State {
    endpoint: Option<Endpoint>,
    relay_url: Option<RelayUrl>,
    /// A connection to each agent, or the dial everyone asking for it shares.
    clients: HashMap<String, Arc<OnceCell<Dialled>>>,
}

/// A connection to another agent, and a client of its API over it, which keeps its negotiation between calls.
#[derive(Clone)]
struct Dialled {
    connection: iroh_http::Client,
    api: Client,
}

impl AgentDialler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Dial from this endpoint, finding other agents on this relay, from now on.
    pub fn attach(&self, endpoint: Endpoint, relay_url: Option<RelayUrl>) {
        let mut state = self.inner.lock();
        state.endpoint = Some(endpoint);
        state.relay_url = relay_url;
    }

    /// Close every connection, and dial no more.
    pub fn detach(&self) {
        let mut state = self.inner.lock();
        state.endpoint = None;
        for cell in state.clients.values() {
            if let Some(dialled) = cell.get() {
                dialled.connection.close();
            }
        }
        state.clients.clear();
    }

    /// A client of the agent API of the agent with this endpoint ID, over the connection kept to it: dialled now,
    /// unless it already is, or is being.
    pub async fn dial(&self, endpoint_id: &str) -> anyhow::Result<Client> {
        Ok(self.dialled(endpoint_id).await?.api)
    }

    /// A request over the connection to this agent failed: close it, and dial afresh next time.
    pub fn forget(&self, endpoint_id: &str) {
        let forgotten = self.inner.lock().clients.remove(endpoint_id);
        if let Some(dialled) = forgotten.as_ref().and_then(|cell| cell.get()) {
            dialled.connection.close();
        }
    }

    async fn dialled(&self, endpoint_id: &str) -> anyhow::Result<Dialled> {
        let (cell, endpoint, relay_url) = {
            let mut state = self.inner.lock();
            let endpoint = state
                .endpoint
                .clone()
                .context("The connector's endpoint is not up yet")?;
            let cell = state
                .clients
                .entry(endpoint_id.to_owned())
                .or_default()
                .clone();
            (cell, endpoint, state.relay_url.clone())
        };
        let dialled = cell
            .get_or_try_init(|| async {
                let id: EndpointId = endpoint_id
                    .parse()
                    .with_context(|| format!("{endpoint_id} is not an endpoint ID"))?;
                let mut address = EndpointAddr::new(id);
                if let Some(relay_url) = relay_url {
                    address = address.with_relay_url(relay_url);
                }
                // A dial that lands after giving up is dropped, which closes it.
                let connection = match tokio::time::timeout(
                    DIAL_TIMEOUT,
                    iroh_http::Client::connect(&endpoint, address),
                )
                .await
                {
                    Ok(connection) => connection
                        .with_context(|| format!("Dialling connector {endpoint_id} failed"))?,
                    Err(_) => anyhow::bail!("Connector {endpoint_id} did not answer"),
                };
                // Over iroh only the path is sent; the authority is the one iroh-http gives requests it serves.
                let base_url = format!("http://{endpoint_id}{}", iroh_http::wire::ORIGIN_SUFFIX);
                let api = Client::new(ClientConfig::from_service(base_url, connection.clone()));
                anyhow::Ok(Dialled { connection, api })
            })
            .await;
        match dialled {
            Ok(dialled) => Ok(dialled.clone()),
            Err(error) => {
                self.inner.lock().clients.remove(endpoint_id);
                Err(error)
            }
        }
    }
}

/// The cameras crate's courier dials through this.
#[async_trait::async_trait]
impl ctv_agent_cameras::AgentDialler for AgentDialler {
    async fn dial(&self, endpoint_id: &str) -> anyhow::Result<Client> {
        AgentDialler::dial(self, endpoint_id).await
    }
    fn forget(&self, endpoint_id: &str) {
        AgentDialler::forget(self, endpoint_id);
    }
}
