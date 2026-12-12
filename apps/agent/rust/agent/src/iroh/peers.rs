//! The `peers` key: who the agent serves over iroh, as the studio API says (the organisation's other agents and its
//! browsers, browsers through the relay alone). Kept in the spec, so an agent that restarts knows them before it has
//! asked again. Until a studio API that says who they are has been asked, the agent serves those `AGENT_PEERS_FILE`
//! names, or, without it, anyone, as it always did.
//!
//! The list is as old as the last configuration (system/configuration.rs), and a browser becomes a device the moment
//! someone signs in. So a peer that isn't on it is not refused at once: the studio API is asked who the agent serves
//! again first, no more often than every few seconds, and the peer refused only if it still isn't there.

use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use conservationtv_agent_sdk::versions::system_get_v3::SystemPeersRuntime;
use conservationtv_agent_sdk::versions::system_spec_v3::SystemPeers;
use conservationtv_studio_sdk::Client;
use ctv_agent_core::config::{Peer, PeerAllow};
use ctv_agent_core::{Cancel, Runtime};
use parking_lot::RwLock;
use tokio::sync::{Mutex, watch};

/// How long between asking again on account of an unknown peer: however many dial, the studio API is asked this often.
const RECHECK_INTERVAL: Duration = Duration::from_secs(5);
/// How long the studio API gets to say: a peer waiting to be admitted is not kept longer.
const RECHECK_TIMEOUT: Duration = Duration::from_secs(5);

/// The peers the agent serves now, which admission reads for each connection and each request.
#[derive(Clone)]
pub struct PeerList {
    inner: Arc<Inner>,
}

struct Inner {
    studio: Client,
    /// Who the agent serves while the studio hasn't said: the host's list, or anyone.
    fallback: Option<Vec<Peer>>,
    peers: RwLock<Option<Vec<Peer>>>,
    status: watch::Sender<SystemPeersRuntime>,
    /// When the studio API was last asked on account of an unknown peer. Held while asking, so everyone waiting
    /// shares one ask.
    rechecked_at: Mutex<Option<Instant>>,
}

fn status_of(peers: &Option<Vec<Peer>>) -> SystemPeersRuntime {
    SystemPeersRuntime {
        peers: peers.as_ref().map(|peers| peers.len() as f64),
    }
}

impl PeerList {
    pub fn new(studio: Client, fallback: Option<Vec<Peer>>) -> Self {
        let (status, _) = watch::channel(status_of(&fallback));
        let inner = Inner {
            studio,
            peers: RwLock::new(fallback.clone()),
            fallback,
            status,
            rechecked_at: Mutex::new(None),
        };
        Self {
            inner: Arc::new(inner),
        }
    }

    /// The peers to admit; `None` to admit anyone.
    pub fn current(&self) -> Option<Vec<Peer>> {
        self.inner.peers.read().clone()
    }

    /// Whether requests from the peer are answered: anyone while there is no list, then only those on it.
    pub fn serves(&self, endpoint_id: &str) -> bool {
        match &*self.inner.peers.read() {
            None => true,
            Some(peers) => peers.iter().any(|peer| peer.endpoint_id == endpoint_id),
        }
    }

    /// Whether the peer is served, asking the studio API again first when it isn't on the list: it may be a device
    /// made since the list was read. A failed ask leaves the list as it was.
    pub async fn admits(&self, endpoint_id: Option<&str>) -> bool {
        let Some(endpoint_id) = endpoint_id else {
            return self.inner.peers.read().is_none();
        };
        if self.serves(endpoint_id) {
            return true;
        }
        self.recheck().await;
        self.serves(endpoint_id)
    }

    /// Ask who the agent serves, unless that was asked a moment ago.
    async fn recheck(&self) {
        let mut rechecked_at = self.inner.rechecked_at.lock().await;
        if rechecked_at.is_some_and(|at| at.elapsed() < RECHECK_INTERVAL) {
            return;
        }
        *rechecked_at = Some(Instant::now());
        let get = self.inner.studio.device_configuration();
        let asked = tokio::time::timeout(RECHECK_TIMEOUT, async {
            self.inner.studio.handshake().await?;
            anyhow::Ok(get.get().v6().await?)
        })
        .await;
        match asked {
            Ok(Ok(configuration)) => {
                let peers = configuration
                    .peers
                    .into_iter()
                    .map(|peer| Peer {
                        endpoint_id: peer.endpoint_id,
                        allow: PeerAllow {
                            relayed: peer.allow.relayed,
                            direct: peer.allow.direct,
                        },
                    })
                    .collect();
                self.set(Some(peers));
            }
            Ok(Err(error)) => {
                tracing::warn!(error = %format!("{error:#}"), "Asking who the agent serves failed")
            }
            Err(_) => tracing::warn!(
                "Asking who the agent serves failed: the studio API did not answer in time"
            ),
        }
    }

    fn set(&self, peers: Option<Vec<Peer>>) {
        self.inner.status.send_replace(status_of(&peers));
        *self.inner.peers.write() = peers;
    }
}

/// The `peers` key's runtime.
pub struct PeersRuntime {
    list: PeerList,
}

impl PeersRuntime {
    pub fn new(list: PeerList) -> Self {
        Self { list }
    }
}

#[async_trait]
impl Runtime for PeersRuntime {
    type Spec = SystemPeers;
    type Status = SystemPeersRuntime;

    fn status(&self) -> watch::Receiver<SystemPeersRuntime> {
        self.list.inner.status.subscribe()
    }

    async fn execute(&self, spec: SystemPeers, _cancel: Cancel) -> anyhow::Result<()> {
        let peers = spec
            .peers
            .into_iter()
            .map(|peer| Peer {
                endpoint_id: peer.endpoint_id,
                allow: PeerAllow {
                    relayed: peer.allow.relayed,
                    direct: peer.allow.direct,
                },
            })
            .collect();
        self.list.set(Some(peers));
        Ok(())
    }

    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        self.list.set(self.list.inner.fallback.clone());
        Ok(())
    }
}
