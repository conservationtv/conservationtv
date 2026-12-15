//! Whether the relay has each exposure the agent publishes, or covers without publishing it, to give. The moq CLI
//! publishes an exposure as the one broadcast its readers watch, `{exposure path}/live.hang`, whose catalog is the
//! CLI's own: what it carries, each picture by its size; a browser publishing straight to the relay publishes the same
//! broadcast. The agent reads that catalog back through the relay, on a session of its own: while the broadcast is
//! announced there and its catalog comes back, the relay has the exposure to give. That is reported about the exposure
//! (`relay.announced`), and the exposure appearing on the relay or going from it is an event about it
//! (`broadcast.announced`, `broadcast.withdrawn`). It is the one thing about the relay that doesn't depend on anyone
//! watching: a relay asks a publisher only for what viewers take, and the catalog alone pulls no media.
//!
//! Where the catalog names a report (its `stats` section: the publisher reports on itself), the same session follows
//! that too, and says how the publisher's uplink is doing about the exposure ([`crate::uplink`]): a report pulls no
//! media either.
//!
//! A check is of an exposure's broadcast, whatever it is read with. A renewed token is presented in band on the open
//! session (moq-lite-07 AUTH), which carries on. A new URL (another relay) is a new session beside the old, which is
//! closed once the new one has the broadcast, or the old one has lost it: until then the relay has the exposure if
//! either says so, so a move is never taken for the broadcast going.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use conservationtv_schema::reports::metrics::relay as metric;
use conservationtv_schema::reports::{SubjectKind, subject};
use ctv_agent_core::reporting::{
    IntervalSamples, Journal, Monitor, REPORT_INTERVAL, Reporter, Sampler, SeriesTarget,
};
use ctv_agent_moq::moq_net::Path;
use ctv_agent_moq::{Read, Session, each_broadcast, each_snapshot};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::uplink::{UplinkSamples, follow_report};

/// The track every hang broadcast describes itself on.
const CATALOG_TRACK: &str = "catalog.json";

/// How often each exposure is sampled for whether the relay has it; summarised every `REPORT_INTERVAL`.
const SAMPLE: Duration = Duration::from_secs(5);

/// A broadcast to check on the relay: the exposure it is of, the URL to dial, the token presented there (a publisher's
/// own, or a read token for one the agent watches), and the broadcast under it.
#[derive(Clone, PartialEq, Eq)]
pub struct CheckedBroadcast {
    pub exposure_id: String,
    pub connect: String,
    pub token: Option<String>,
    pub broadcast: String,
}

/// The report a catalog names, if any. Every other section is the player's business, so passed over; a `stats`
/// section that is not one is taken as none rather than failing the catalog.
fn report_of(catalog: &serde_json::Value) -> Option<String> {
    let track = catalog.get("stats")?.get("track")?.as_str()?;
    (!track.is_empty()).then(|| track.to_owned())
}

/// Aborts a task when dropped.
struct Aborting(JoinHandle<()>);

impl Drop for Aborting {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// One session checking a broadcast: whether the relay has it (announced there, and a catalog read back since it
/// was), the publisher's reports read there, and the session itself. Closed when dropped.
struct Reading {
    there: Arc<AtomicBool>,
    uplink: Arc<Mutex<UplinkSamples>>,
    session: Option<Session>,
    _following: Option<Aborting>,
}

impl Reading {
    /// Dial the relay at the check's URL and follow its broadcast's catalog there, and the report it names, if any.
    /// A subscription that fails or ends, as when the publisher restarts, is made again after a second.
    fn new(checked: &CheckedBroadcast) -> Self {
        let there = Arc::new(AtomicBool::new(false));
        let uplink = Arc::new(Mutex::new(UplinkSamples::default()));
        let label = format!("relay check of {}", checked.exposure_id);
        let session = match Session::open(&checked.connect, checked.token.clone(), label) {
            Ok(session) => session,
            Err(error) => {
                tracing::error!(exposure_id = %checked.exposure_id, "Checking the exposure on the relay failed: {error:#}");
                return Self {
                    there,
                    uplink,
                    session: None,
                    _following: None,
                };
            }
        };
        let origin = session.origin();
        let broadcast = checked.broadcast.clone();
        let path = Path::new(&broadcast).unwrap_or_default();
        let (on_there, on_uplink) = (there.clone(), uplink.clone());
        let (reset_there, reset_uplink) = (there.clone(), uplink.clone());
        let following = tokio::spawn(async move {
            // Followed across publisher identities: a restarted publisher is a new identity at the same path, read
            // anew. The relay has it once a catalog has come back from this one, and its reports are graded afresh.
            each_broadcast(
                &origin,
                &broadcast,
                move |active| {
                    let there = on_there.clone();
                    let uplink = on_uplink.clone();
                    let path = path.clone();
                    async move { follow_catalog(active, path, there, uplink).await }
                },
                move || {
                    reset_there.store(false, Ordering::Relaxed);
                    let mut uplink = reset_uplink.lock();
                    uplink.named = false;
                    uplink.clear();
                },
            )
            .await;
        });
        Self {
            there,
            uplink,
            session: Some(session),
            _following: Some(Aborting(following)),
        }
    }

    fn there(&self) -> bool {
        self.there.load(Ordering::Relaxed)
    }

    /// Present `token` on the session from now on.
    fn renew(&self, token: Option<String>) {
        if let Some(session) = &self.session {
            session.renew(token);
        }
    }
}

/// Follow one identity of the broadcast: its catalog, which says the relay has it and names its report, and that
/// report while it is named, into `uplink`.
async fn follow_catalog(
    active: ctv_agent_moq::moq_net::broadcast::Consumer,
    path: Path,
    there: Arc<AtomicBool>,
    uplink: Arc<Mutex<UplinkSamples>>,
) {
    let (named, mut naming) = watch::channel::<Option<String>>(None);
    let reporting = {
        let active = active.clone();
        let uplink = uplink.clone();
        async move {
            let mut following: Option<Aborting> = None;
            loop {
                let track = naming.borrow_and_update().clone();
                drop(following.take());
                uplink.lock().named = track.is_some();
                if let Some(track) = track {
                    let report = follow_report(active.clone(), path.clone(), track, uplink.clone());
                    following = Some(Aborting(tokio::spawn(report)));
                }
                if naming.changed().await.is_err() {
                    return;
                }
            }
        }
    };
    let catalogs =
        each_snapshot::<serde_json::Value>(&active, CATALOG_TRACK, Read::Latest, |catalog, _| {
            there.store(true, Ordering::Relaxed);
            named.send_if_modified(|current| {
                let report = report_of(&catalog);
                let changed = *current != report;
                *current = report;
                changed
            });
        });
    tokio::join!(reporting, catalogs);
}

/// A checked broadcast: the exposure it is of, the URL it is read at now, as `connect`, and the session reading it
/// there; and the one it replaced, while that is kept.
struct Checked {
    exposure_id: String,
    connect: String,
    current: Reading,
    previous: Option<Reading>,
}

impl Checked {
    /// Whether the relay has the broadcast, by either session; the replaced one closed once it no longer matters.
    fn settle(&mut self) -> bool {
        if let Some(previous) = &self.previous
            && (self.current.there() || !previous.there())
        {
            self.previous = None;
        }
        self.current.there() || self.previous.as_ref().is_some_and(Reading::there)
    }

    /// Add the uplink as the session the relay is taken to have the broadcast by reads it (the new one once it has
    /// it, the old one until then), and forget what the other read.
    fn sample_uplink(&self, samples: &mut IntervalSamples) {
        let by_previous = self.previous.is_some() && !self.current.there();
        let readings = [Some(&self.current), self.previous.as_ref()];
        for (index, reading) in readings.into_iter().enumerate() {
            let Some(reading) = reading else { continue };
            let mut uplink = reading.uplink.lock();
            if (index == 1) == by_previous {
                uplink.sample_into(samples, &self.exposure_id);
            } else {
                uplink.clear();
            }
        }
    }
}

/// What tells one check from another: the exposure and its broadcast, not the token it is read with.
type CheckKey = (String, String);

fn check_key(checked: &CheckedBroadcast) -> CheckKey {
    (checked.exposure_id.clone(), checked.broadcast.clone())
}

/// The checks and what the last sample found, which the sampler reads.
struct Checks {
    checked: Mutex<BTreeMap<CheckKey, Checked>>,
    /// The exposures the relay had at the last sample: what a change is told from.
    had: Mutex<BTreeSet<String>>,
    journal: Journal,
}

impl Monitor for Checks {
    /// Sample whether the relay has each exposure, and say which came onto it or went since the last sample.
    fn sample<'a>(&'a self, samples: &'a mut IntervalSamples) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let mut has = BTreeSet::new();
            let mut changes = Vec::new();
            {
                let mut checked = self.checked.lock();
                let had = self.had.lock();
                for check in checked.values_mut() {
                    let there = check.settle();
                    samples.add(
                        &check.exposure_id,
                        metric::ANNOUNCED,
                        if there { 1.0 } else { 0.0 },
                    );
                    check.sample_uplink(samples);
                    if there {
                        has.insert(check.exposure_id.clone());
                    }
                    if there != had.contains(&check.exposure_id) {
                        changes.push((check.exposure_id.clone(), there));
                    }
                }
            }
            for (exposure_id, there) in changes {
                let kind = if there {
                    "broadcast.announced"
                } else {
                    "broadcast.withdrawn"
                };
                self.journal.event(
                    kind,
                    serde_json::Map::new(),
                    Some(subject(SubjectKind::Exposure, &exposure_id)),
                );
            }
            *self.had.lock() = has;
            Ok(())
        })
    }

    fn target(&self, key: &str) -> Option<SeriesTarget> {
        Some(SeriesTarget {
            subject_id: Some(subject(SubjectKind::Exposure, key)),
            dimensions: Default::default(),
        })
    }
}

/// What checking adds to its sampler's status: nothing.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Checking {}

/// Whether the relay has each exposure it is given, each checked while it is given, reported while there are any:
/// those MediaMTX publishes (the `streams` key), and those the agent watches (the `relayTraffic` key).
pub struct RelayCheck {
    checks: Arc<Checks>,
    sampler: Sampler<Checking>,
}

impl RelayCheck {
    /// Reports through `reporter`, and tells `journal` of each exposure coming onto the relay or going from it.
    pub fn new(reporter: &Reporter, journal: Journal) -> Self {
        let checks = Arc::new(Checks {
            checked: Mutex::new(BTreeMap::new()),
            had: Mutex::new(BTreeSet::new()),
            journal,
        });
        let sampler = Sampler::new(reporter, checks.clone(), Checking {});
        Self { checks, sampler }
    }

    /// Checks each broadcast, and no other. A renewed token is presented on the session reading it; one read at a new
    /// URL is read there beside the old until it is clear what the new one says.
    pub fn set(&self, broadcasts: Vec<CheckedBroadcast>) {
        let wanted: BTreeMap<CheckKey, CheckedBroadcast> = broadcasts
            .into_iter()
            .map(|checked| (check_key(&checked), checked))
            .collect();
        let checking = {
            let mut checked = self.checks.checked.lock();
            checked.retain(|key, _| wanted.contains_key(key));
            for (key, broadcast) in wanted {
                match checked.get_mut(&key) {
                    None => {
                        let check = Checked {
                            exposure_id: broadcast.exposure_id.clone(),
                            connect: broadcast.connect.clone(),
                            current: Reading::new(&broadcast),
                            previous: None,
                        };
                        checked.insert(key, check);
                    }
                    Some(check) if check.connect == broadcast.connect => {
                        check.current.renew(broadcast.token)
                    }
                    Some(check) => {
                        let replaced =
                            std::mem::replace(&mut check.current, Reading::new(&broadcast));
                        check.previous = Some(replaced);
                        check.connect = broadcast.connect;
                    }
                }
            }
            !checked.is_empty()
        };
        self.report(checking);
    }

    pub fn close(&self) {
        self.set(Vec::new());
    }

    /// Stop sampling for good when the agent stops, and close every check.
    pub fn dispose(&self) {
        self.close();
        self.sampler.stop();
    }

    /// Sample while there is anything checked, and not otherwise.
    fn report(&self, checking: bool) {
        let running = self.sampler.running();
        if checking && !running {
            self.sampler.start(SAMPLE, REPORT_INTERVAL);
        }
        if !checking && running {
            self.sampler.stop();
        }
        if !checking {
            self.checks.had.lock().clear();
        }
    }
}
