//! The `relayTraffic` key: what the MoQ relays carry of the exposures the agent covers, as the relays count it. The
//! stats path the studio API hands out (`organisations.gateways.stats.connect`) is the organisation's root on the
//! relay, where each relay node serving it mounts its view of the root's traffic ([`super::follow`]): what it received
//! and sent of each delivery beneath the root, by stats tier, which are summed. The agent follows every node's, samples
//! every few seconds how fast each exposure's delivery's counters moved, and each interval submits each exposure's
//! summary: what the relays received of it, which is what actually left this agent for the internet, what they sent on
//! to its viewers, how many watch, and of what they had for those viewers, the share they skipped because the viewers
//! could not take it in time (`relay.stale.share`).
//!
//! The spec says where to read the stats, each URL with its token beside it, and each exposure by the path its
//! broadcasts are beneath on the relay (`ctv_agent_gateway::configuration`, from the `streams` key's publishers and the
//! exposures it watches), so the publishers' own URLs and tokens never reach it. With no exposures the relays are still
//! followed, and nothing is reported.
//!
//! The agent covers some exposures it does not publish: one a browser publishes straight to the relay, or one nobody
//! else covers. For each it is told where to read it (`watched`), and reads its catalog back through the relay, as the
//! `streams` key does for each exposure it publishes (`ctv_agent_gateway::relay_check`). A
//! renewed watch or stats token is presented in band on the session already open, so neither the check nor the
//! counters notice it. Stats at a new URL (another relay, once the first stopped answering) are followed afresh and the
//! old ones stopped, which takes each node's counters with it until the new connection's first frame, so the sample or
//! two after have no rates.
//!
//! A relay that publishes no stats by MoQ but answers with a stats page (an IRLrelays relay) is covered the same way:
//! each exposure there is named with its page (`pages`), which is polled for whether the relay has it and what it
//! receives ([`super::pages`]). Those are reported about on their own, whether or not any MoQ relay is followed.

use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
// The current contract's status, which says `pages`; the generated v3 is from before it did.
use conservationtv_agent_sdk::current::SystemRelayTrafficRuntime;
use conservationtv_schema::reports::metrics::relay as metric;
use conservationtv_schema::reports::{SubjectKind, subject};
use ctv_agent_core::reporting::{
    IntervalSamples, Monitor, REPORT_INTERVAL, SampledStatus, Sampler,
};
use ctv_agent_core::{Cancel, Ctx, Runtime};
use ctv_agent_gateway::RelayTrafficSpec;
use ctv_agent_gateway::relay_check::{CheckedBroadcast, RelayCheck};
use ctv_agent_gateway::spec::ExposurePath;
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use super::counters::{Counters, Direction, rate, stale_share, viewers};
use super::follow::{Following, follow_stats};
use super::pages::RelayPages;
use crate::{mapped, now_iso};

/// How often the counters are sampled; each exposure's summary is submitted every `REPORT_INTERVAL`.
const SAMPLE: Duration = Duration::from_secs(5);

/// What following the relays adds to their sampler's status.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayReads {
    /// How many stats sources are followed.
    pub sources: usize,
    /// How many relay nodes' counters there are.
    pub nodes: usize,
    /// How many relays' stats pages are polled.
    pub pages: usize,
    /// ISO 8601: when the counters were last sampled.
    pub last_sampled_at: Option<String>,
}

struct TrafficState {
    paths: Vec<ExposurePath>,
    previous: Option<(Counters, Instant)>,
}

/// The sampler's monitor: each exposure's rates since the last sample.
struct TrafficMonitor {
    counters: Arc<Mutex<Counters>>,
    state: Mutex<TrafficState>,
    sampler: OnceLock<Weak<Sampler<RelayReads>>>,
}

impl Monitor for TrafficMonitor {
    fn sample<'a>(&'a self, samples: &'a mut IntervalSamples) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let now = Instant::now();
            // Each node's view is replaced whole as states arrive, so a copy holds.
            let snapshot = self.counters.lock().clone();
            let nodes = snapshot.len();
            {
                let mut state = self.state.lock();
                if let Some((previous, at)) = &state.previous {
                    let seconds = now.duration_since(*at).as_secs_f64();
                    for path in &state.paths {
                        add_samples(samples, path, &snapshot, previous, seconds);
                    }
                }
                state.previous = Some((snapshot, now));
            }
            if let Some(sampler) = self.sampler.get().and_then(Weak::upgrade) {
                let at = now_iso();
                sampler.update(|reads| {
                    reads.nodes = nodes;
                    reads.last_sampled_at = Some(at);
                });
            }
            Ok(())
        })
    }
}

/// Add an exposure's rates to its interval, each only when some node had its stats at both samples.
fn add_samples(
    samples: &mut IntervalSamples,
    path: &ExposurePath,
    snapshot: &Counters,
    previous: &Counters,
    seconds: f64,
) {
    let key = subject(SubjectKind::Exposure, &path.exposure_id);
    let received = rate(
        snapshot,
        previous,
        Direction::Received,
        &path.prefix,
        seconds,
    );
    let sent = rate(snapshot, previous, Direction::Sent, &path.prefix, seconds);
    if let Some(received) = received {
        samples.add(&key, metric::INGEST_BITRATE, received);
    }
    if let Some(sent) = sent {
        samples.add(&key, metric::EGRESS_BITRATE, sent);
        samples.add(&key, metric::VIEWERS, viewers(snapshot, &path.prefix));
    }
    if let Some(stale) = stale_share(snapshot, previous, &path.prefix) {
        samples.add(&key, metric::STALE_SHARE, stale);
    }
}

/// Reports what the relays carry of the exposures the agent covers, from the stats each relay node publishes, and
/// whether the relay has each it watches, or, on a relay with a stats page, each its page says of.
pub struct RelayTrafficRuntime {
    monitor: Arc<TrafficMonitor>,
    sampler: Arc<Sampler<RelayReads>>,
    relay_check: RelayCheck,
    relay_pages: RelayPages,
    /// Each stats source being followed, by its URL, with how to renew its token and stop following it.
    sources: Mutex<BTreeMap<String, Following>>,
    status: watch::Receiver<SystemRelayTrafficRuntime>,
    mapping: JoinHandle<()>,
}

impl RelayTrafficRuntime {
    pub fn new(ctx: &Ctx) -> Self {
        let monitor = Arc::new(TrafficMonitor {
            counters: Arc::new(Mutex::new(Counters::new())),
            state: Mutex::new(TrafficState {
                paths: Vec::new(),
                previous: None,
            }),
            sampler: OnceLock::new(),
        });
        let sampler = Arc::new(Sampler::new(
            &ctx.reporter,
            monitor.clone(),
            RelayReads::default(),
        ));
        let _ = monitor.sampler.set(Arc::downgrade(&sampler));
        let (status, mapping) = mapped(sampler.status(), |status: &SampledStatus<RelayReads>| {
            SystemRelayTrafficRuntime {
                last_error: status.sampler.last_error.clone(),
                last_sampled_at: status.extra.last_sampled_at.clone(),
                last_submitted_at: status.sampler.last_submitted_at.clone(),
                nodes: status.extra.nodes as f64,
                pages: status.extra.pages as f64,
                pending: status.sampler.pending as f64,
                running: status.sampler.running,
                sources: status.extra.sources as f64,
                submitted: status.sampler.submitted as f64,
            }
        });
        Self {
            monitor,
            sampler,
            relay_check: RelayCheck::new(&ctx.reporter, ctx.journal.clone()),
            relay_pages: RelayPages::new(&ctx.reporter, ctx.journal.clone()),
            sources: Mutex::new(BTreeMap::new()),
            status,
            mapping,
        }
    }

    /// Follow the stats of each source, and only those, each with its latest token.
    fn follow(&self, wanted: BTreeMap<String, Option<String>>) -> usize {
        let mut sources = self.sources.lock();
        sources.retain(|url, following| {
            let keep = wanted.contains_key(url);
            if !keep {
                following.stop();
            }
            keep
        });
        for (url, token) in wanted {
            match sources.get(&url) {
                Some(following) => following.renew(token),
                None => {
                    let following = follow_stats(&url, token, self.monitor.counters.clone());
                    sources.insert(url, following);
                }
            }
        }
        sources.len()
    }

    /// Stop following every source, and drop what was not submitted.
    fn stop_sampling(&self) {
        self.follow(BTreeMap::new());
        {
            let mut state = self.monitor.state.lock();
            state.paths.clear();
            state.previous = None;
        }
        self.sampler.stop();
        self.sampler.update(|reads| {
            reads.sources = 0;
            reads.nodes = 0;
        });
    }
}

#[async_trait]
impl Runtime for RelayTrafficRuntime {
    type Spec = RelayTrafficSpec;
    type Status = SystemRelayTrafficRuntime;

    fn status(&self) -> watch::Receiver<SystemRelayTrafficRuntime> {
        self.status.clone()
    }

    /// Follow the stats at each of the spec's sources, report about each of its exposures, watch each it names to
    /// watch, and poll each page it names. A source, watch or page no longer given is stopped; a source or a watch with
    /// a renewed token carries on with it, presented in band on its live session, and one at a new URL starts afresh.
    async fn execute(&self, spec: RelayTrafficSpec, _cancel: Cancel) -> anyhow::Result<()> {
        let watched = spec
            .watched
            .iter()
            .map(|watched| CheckedBroadcast {
                exposure_id: watched.exposure_id.clone(),
                connect: watched.connect.clone(),
                token: watched.token.clone(),
                broadcast: watched.broadcast.clone(),
            })
            .collect();
        self.relay_check.set(watched);
        self.relay_pages.set(&spec.pages);
        let wanted = spec
            .sources
            .iter()
            .map(|source| (source.connect.clone(), source.token.clone()))
            .collect();
        let sources = self.follow(wanted);
        self.monitor.state.lock().paths = spec.exposures;
        let pages = self.relay_pages.size();
        self.sampler.update(|reads| {
            reads.sources = sources;
            reads.pages = pages;
        });
        if sources == 0 {
            self.stop_sampling();
            return Ok(());
        }
        if self.sampler.running() {
            return Ok(());
        }
        self.monitor.state.lock().previous = None;
        self.sampler.start(SAMPLE, REPORT_INTERVAL);
        Ok(())
    }

    /// Stop following every source, watching every exposure and polling every page, and drop what was not submitted.
    /// Safe when it never started.
    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        self.relay_check.close();
        self.relay_pages.close();
        self.sampler.update(|reads| reads.pages = 0);
        self.stop_sampling();
        Ok(())
    }

    /// Stop following and sampling for good when the agent stops.
    async fn dispose(&self) {
        self.follow(BTreeMap::new());
        self.relay_check.dispose();
        self.relay_pages.close();
        self.sampler.stop();
    }
}

impl Drop for RelayTrafficRuntime {
    fn drop(&mut self) {
        self.mapping.abort();
    }
}
