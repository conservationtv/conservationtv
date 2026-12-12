//! The `probes` key (runtime.ts): whether each camera the agent's streams come from is there, asked every interval
//! whether or not anything reads it (rtsp.rs). MediaMTX pulls a camera only while one of its paths is read, so a camera
//! nobody is watching would otherwise be gone without anything saying so. Each answer is a sample of `camera.reachable`
//! about the camera's device, and how long it took when it came; a camera that stops answering, or starts again, is an
//! event about it too, saying why (`camera.unreachable`, `camera.reachable`).
//!
//! Every `CLOCK_CHECK`, a probe also reads the camera's clock off one of its streams (`read_camera_clock`): a sample of
//! `camera.clock.offset` when the camera sent a sender report in time, and a reading for its clock trust (clock.rs),
//! which has the gateway pass on the camera's own capture times while it is trusted. That plays a stream for as long
//! as the first report takes, so it is done less often than the camera is asked whether it is there.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use conservationtv_agent_sdk::versions::system_spec_v3::SystemProbes;
use conservationtv_schema::reports::metrics::camera as camera_metrics;
use ctv_agent_core::reporting::{IntervalSamples, Journal, Monitor, SampledStatus, Sampler};
use ctv_agent_core::{Cancel, Ctx, Runtime};
use futures_util::future::{BoxFuture, join_all};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::watch;

use crate::clock::{CameraClocks, camera_host_of};
use crate::machine::{iso, now_ms};
use crate::rtsp::{describe_stream, read_camera_clock};

/// How long a camera has to answer.
const TIMEOUT: Duration = Duration::from_millis(4_000);
/// How often each camera's clock is read, at most.
const CLOCK_CHECK_MS: i64 = 30_000;
/// How long a camera has to send a sender report once its stream plays: RFC 3550 sends them every 5 s or so.
const CLOCK_TIMEOUT: Duration = Duration::from_millis(7_000);

/// What probing adds to its sampler's status.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeReads {
    /// How many cameras are probed.
    pub cameras: usize,
    /// The subjects of those that did not answer last time, each with why.
    pub unreachable: BTreeMap<String, String>,
    /// ISO 8601.
    pub last_probed_at: Option<String>,
}

/// The `probes` key's status (`system.get`'s `SystemProbesRuntime`).
pub type ProbesStatus = SampledStatus<ProbeReads>;

/// A camera to probe: the URL to ask for a stream description, credentials included, and what it is reported about.
#[derive(Debug, Clone)]
struct Probe {
    subject_id: String,
    url: String,
}

#[derive(Default)]
struct ProbeState {
    cameras: Vec<Probe>,
    interval_ms: u64,
    /// Why each camera that did not answer last time didn't, by subject: what a change is told from.
    unreachable: HashMap<String, String>,
    /// The subjects probed at least once since the spec named them: a first answer is news only when it is bad.
    probed: HashSet<String>,
    /// When each camera's clock was read last, by subject (epoch milliseconds).
    clock_read_at: HashMap<String, i64>,
}

struct Shared {
    state: Mutex<ProbeState>,
    journal: Journal,
    clocks: Arc<CameraClocks>,
    sampler: OnceLock<Arc<Sampler<ProbeReads>>>,
}

impl Shared {
    fn sampler(&self) -> &Sampler<ProbeReads> {
        self.sampler
            .get()
            .expect("the sampler is set as the runtime is made")
    }

    /// What a probe said of a camera: a change in whether it answers, or in why not, is an event.
    fn probed(&self, probe: &Probe, described: &Result<f64, String>) {
        let mut state = self.state.lock();
        let subject_id = &probe.subject_id;
        let before = state.unreachable.get(subject_id).cloned();
        let first = state.probed.insert(subject_id.clone());
        match described {
            Ok(_) => {
                state.unreachable.remove(subject_id);
                if before.is_some() {
                    self.journal
                        .event("camera.reachable", Map::new(), Some(subject_id.clone()));
                }
            }
            Err(reason) => {
                state.unreachable.insert(subject_id.clone(), reason.clone());
                // Said when it stops answering, and again when why changes; not every time it still doesn't.
                if first || before.as_deref() != Some(reason) {
                    let mut data = Map::new();
                    data.insert("reason".to_owned(), Value::String(reason.clone()));
                    self.journal
                        .event("camera.unreachable", data, Some(subject_id.clone()));
                }
            }
        }
    }
}

/// Asks every camera at once, and samples what each said.
struct ProbeMonitor(Arc<Shared>);

impl Monitor for ProbeMonitor {
    fn sample<'a>(&'a self, samples: &'a mut IntervalSamples) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let shared = &self.0;
            // Each camera's clock is read when it was not read in the last `CLOCK_CHECK_MS`.
            let (cameras, clock_reads) = {
                let mut state = shared.state.lock();
                let now = now_ms();
                let cameras = state.cameras.clone();
                let mut due = Vec::new();
                for camera in &cameras {
                    let Some(host) = camera_host_of(&camera.url) else {
                        continue;
                    };
                    let last = state.clock_read_at.get(&camera.subject_id);
                    if last.is_some_and(|last| now - last < CLOCK_CHECK_MS) {
                        continue;
                    }
                    state.clock_read_at.insert(camera.subject_id.clone(), now);
                    due.push((camera.clone(), host));
                }
                (cameras, due)
            };
            let described = join_all(
                cameras
                    .iter()
                    .map(|camera| describe_stream(&camera.url, TIMEOUT)),
            );
            let clocks = join_all(
                clock_reads
                    .iter()
                    .map(|(camera, _)| read_camera_clock(&camera.url, CLOCK_TIMEOUT)),
            );
            let (described, clocks) = tokio::join!(described, clocks);
            // A sample of its offset when it sent a report in time, and a reading for its trust either way.
            for ((camera, host), read) in clock_reads.iter().zip(clocks) {
                if let Ok(offset) = read {
                    samples.add(&camera.subject_id, camera_metrics::CLOCK_OFFSET, offset);
                }
                shared.clocks.observe(host, read.ok(), now_ms());
            }
            for (camera, described) in cameras.iter().zip(described) {
                samples.add(
                    &camera.subject_id,
                    camera_metrics::REACHABLE,
                    if described.is_ok() { 1.0 } else { 0.0 },
                );
                if let Ok(seconds) = described {
                    samples.add(&camera.subject_id, camera_metrics::PROBE_DURATION, seconds);
                }
                shared.probed(camera, &described);
            }
            let unreachable = unreachable_of(&shared.state.lock());
            let probed_at = iso(now_ms());
            shared.sampler().update(|reads| {
                reads.unreachable = unreachable;
                reads.last_probed_at = Some(probed_at);
            });
            Ok(())
        })
    }
}

fn unreachable_of(state: &ProbeState) -> BTreeMap<String, String> {
    state
        .unreachable
        .iter()
        .map(|(subject, reason)| (subject.clone(), reason.clone()))
        .collect()
}

/// The hosts of the cameras probed: those whose clocks are kept (clock.rs).
fn hosts_of(cameras: &[Probe]) -> BTreeSet<String> {
    cameras
        .iter()
        .filter_map(|camera| camera_host_of(&camera.url))
        .collect()
}

/// Asks each camera whether it is there, and reports what it says about the camera's device: the `probes` key's
/// runtime.
pub struct ProbesRuntime {
    shared: Arc<Shared>,
    sampler: Arc<Sampler<ProbeReads>>,
}

impl ProbesRuntime {
    /// Reporting through the agent's reporter and journal, and feeding `clocks` each camera's clock readings.
    pub fn new(ctx: &Ctx, clocks: Arc<CameraClocks>) -> Self {
        let shared = Arc::new(Shared {
            state: Mutex::new(ProbeState::default()),
            journal: ctx.journal.clone(),
            clocks,
            sampler: OnceLock::new(),
        });
        let sampler = Arc::new(Sampler::new(
            &ctx.reporter,
            Arc::new(ProbeMonitor(shared.clone())),
            ProbeReads::default(),
        ));
        let _ = shared.sampler.set(sampler.clone());
        Self { shared, sampler }
    }

    /// Probe the spec's cameras, every interval, from now on. Only a changed interval starts the timer afresh.
    pub fn apply(&self, spec: &SystemProbes) {
        let cameras: Vec<Probe> = spec
            .cameras
            .iter()
            .map(|camera| Probe {
                subject_id: camera.subject_id.clone(),
                url: camera.url.clone(),
            })
            .collect();
        let interval_ms = spec.interval_ms.max(0.0) as u64;
        let (count, unreachable, same_interval) = {
            let mut state = self.shared.state.lock();
            let named: HashSet<&String> = cameras.iter().map(|camera| &camera.subject_id).collect();
            state
                .unreachable
                .retain(|subject, _| named.contains(subject));
            state.probed.retain(|subject| named.contains(subject));
            state
                .clock_read_at
                .retain(|subject, _| named.contains(subject));
            state.cameras = cameras.clone();
            let same_interval = state.interval_ms == interval_ms;
            (cameras.len(), unreachable_of(&state), same_interval)
        };
        self.shared.clocks.keep(&hosts_of(&cameras));
        self.sampler.update(|reads| {
            reads.cameras = count;
            reads.unreachable = unreachable;
        });
        if count == 0 {
            self.teardown();
            return;
        }
        if self.sampler.running() && same_interval {
            return;
        }
        self.shared.state.lock().interval_ms = interval_ms;
        let interval = Duration::from_millis(interval_ms);
        self.sampler.start(interval, interval);
    }

    /// Stop probing, and drop what was not submitted. Safe when it never started.
    pub fn teardown(&self) {
        {
            let mut state = self.shared.state.lock();
            state.cameras.clear();
            state.unreachable.clear();
            state.probed.clear();
            state.clock_read_at.clear();
        }
        self.shared.clocks.keep(&BTreeSet::new());
        self.sampler.stop();
        self.sampler.update(|reads| {
            reads.cameras = 0;
            reads.unreachable.clear();
        });
    }
}

#[async_trait]
impl Runtime for ProbesRuntime {
    type Spec = SystemProbes;
    type Status = ProbesStatus;

    fn status(&self) -> watch::Receiver<ProbesStatus> {
        self.sampler.status()
    }

    async fn execute(&self, spec: SystemProbes, _cancel: Cancel) -> anyhow::Result<()> {
        self.apply(&spec);
        Ok(())
    }

    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        self.teardown();
        Ok(())
    }

    /// The agent stops: the timer stops for good.
    async fn dispose(&self) {
        self.sampler.stop();
    }
}
