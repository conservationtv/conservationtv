//! Following the relays' traffic stats over MoQ (moq-relay 0.22). With `[stats] roots` on, a relay mounts the stats of
//! the root a session is scoped to, read-only, at `<root>/.stats`: each node serving the root announces its view there
//! as a broadcast, `.stats/node/<node>`, relative to the session. The view's `prefix.json` track, asked for by name, is
//! the root's traffic by stats tier, each with its direct children ([`super::counters::Prefix`]): one entry per path
//! segment beneath the root, which for an organisation's root is one per delivery. It is a moq-json snapshot track, a
//! full value then merge patches, which moq-json's snapshot consumer folds. Every node's are followed into one set of
//! counters, kept by the relay and node they are from, which the runtime samples. Nothing here knows about exposures
//! or rates ([`super::counters`]).

use std::collections::HashMap;
use std::sync::Arc;

use ctv_agent_moq::moq_net::origin;
use ctv_agent_moq::{Announced, Read, Session, each_broadcast, each_snapshot};
use parking_lot::Mutex;
use tokio::task::JoinHandle;

use super::counters::{Counters, NodeTraffic, Prefix, children_of};

/// Where a relay mounts the stats of the session's root, relative to it.
const STATS: &str = ".stats";

/// A root's traffic, with its direct children's: the empty broadcast prefix of the root's view.
const PREFIX_TRACK: &str = "prefix.json";

/// Aborts a task when dropped.
struct Aborting(JoinHandle<()>);

impl Drop for Aborting {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A source being followed: how to present its renewed token on the live session, and how to stop following it.
pub struct Following {
    session: Mutex<Option<Session>>,
    following: Mutex<Option<Aborting>>,
}

impl Following {
    /// Present a renewed token in band on the live session, so the counters carry on.
    pub fn renew(&self, token: Option<String>) {
        if let Some(session) = &*self.session.lock() {
            session.renew(token);
        }
    }

    /// Stop following, taking the source's nodes' counters with it.
    pub fn stop(&self) {
        drop(self.following.lock().take());
        drop(self.session.lock().take());
    }
}

/// Follow the stats at `url`, admitted by `token`, into `counters`: every node's view of the dialed root, announced
/// beneath its stats mount, until stopped. A renewed token is presented in band on the live session
/// ([`Following::renew`]), so the counters carry on. A node's counters are kept by the relay it is on and its path, so
/// two sources following one node write the same counters; a node no longer followed, withdrawn or with its source
/// stopped, leaves them.
pub fn follow_stats(url: &str, token: Option<String>, counters: Arc<Mutex<Counters>>) -> Following {
    let stopped = Following {
        session: Mutex::new(None),
        following: Mutex::new(None),
    };
    let dialed = match url::Url::parse(url) {
        Ok(dialed) => dialed,
        Err(error) => {
            tracing::error!("The relay's stats URL is not one: {error}");
            return stopped;
        }
    };
    let session = match Session::open(url, token, "relay stats") {
        Ok(session) => session,
        Err(error) => {
            tracing::error!("Following the relay's stats failed: {error:#}");
            return stopped;
        }
    };
    let relay = match (dialed.host_str(), dialed.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_owned(),
        (None, _) => String::new(),
    };
    let path = percent_encoding::percent_decode_str(dialed.path()).decode_utf8_lossy();
    let root = path.trim_matches('/').to_owned();
    let origin = session.origin();
    let following = tokio::spawn(async move {
        // Follow each node's view while it is announced, stopping every one when this source is stopped.
        let mut announced = match Announced::new(&origin, STATS) {
            Ok(announced) => announced,
            Err(error) => {
                tracing::error!("The relay's stats mount cannot be listed: {error:#}");
                return;
            }
        };
        let mut followed: HashMap<String, FollowedNode> = HashMap::new();
        while let Some((beneath, present)) = announced.next().await {
            // Each node's view, followed while it is announced; anything else beneath the mount is not a node's.
            let Some(name) = beneath.strip_prefix("node/") else {
                continue;
            };
            if name.is_empty() || name.contains('/') {
                continue;
            }
            let prefix = format!("{STATS}/{beneath}");
            let node = format!("{relay}/{root}/{prefix}");
            followed.remove(&node);
            if present {
                let view = follow_node(&origin, &prefix, &root, &node, &counters);
                followed.insert(node, view);
            }
        }
    });
    Following {
        session: Mutex::new(Some(session)),
        following: Mutex::new(Some(Aborting(following))),
    }
}

/// One node's view being followed. Dropped, it takes the node's counters with it, unless another follower of the node
/// (a renewed token's) has written others since.
struct FollowedNode {
    node: String,
    counters: Arc<Mutex<Counters>>,
    mine: Arc<Mutex<Option<NodeTraffic>>>,
    _following: Aborting,
}

impl Drop for FollowedNode {
    fn drop(&mut self) {
        self._following.0.abort();
        let mine = self.mine.lock().take();
        let mut counters = self.counters.lock();
        if mine.is_some() && counters.get(&self.node) == mine.as_ref() {
            counters.remove(&self.node);
        }
    }
}

/// Follow one node's view: its `prefix.json` into `counters`, for as long as the node announces it, across a restarted
/// node's new identity, each state the snapshots and patches fold to.
fn follow_node(
    origin: &origin::Consumer,
    path: &str,
    root: &str,
    node: &str,
    counters: &Arc<Mutex<Counters>>,
) -> FollowedNode {
    let mine = Arc::new(Mutex::new(None));
    let (origin, path) = (origin.clone(), path.to_owned());
    let (writing, written, key, root) = (
        counters.clone(),
        mine.clone(),
        node.to_owned(),
        root.to_owned(),
    );
    let following = tokio::spawn(async move {
        each_broadcast(
            &origin,
            &path,
            move |active| {
                let (counters, mine, node, root) =
                    (writing.clone(), written.clone(), key.clone(), root.clone());
                async move {
                    each_snapshot::<Prefix>(&active, PREFIX_TRACK, Read::Each, |prefix, _| {
                        let traffic = NodeTraffic {
                            root: root.clone(),
                            children: children_of(&prefix),
                        };
                        *mine.lock() = Some(traffic.clone());
                        counters.lock().insert(node.clone(), traffic);
                    })
                    .await;
                }
            },
            || {},
        )
        .await;
    });
    FollowedNode {
        node: node.to_owned(),
        counters: counters.clone(),
        mine,
        _following: Aborting(following),
    }
}
