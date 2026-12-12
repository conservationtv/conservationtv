//! The `metrics` key, fulfilled by MediaMTX's metrics, shipped to the studio API per path. On one timer, every few
//! seconds, read its metrics page for each path's state, readers, and how fast its byte and frame-error counters moved
//! since the last read; the read that ends an interval then submits each path's samples summarised (least, greatest,
//! mean and last), so each path is a series of its own: about the exposure the spec says it delivers, or, while the
//! spec names no paths, about the agent's device with the path as the `path` dimension. A path the spec does not name
//! is not reported. A path missing from a read counts as not ready with nothing flowing, so one that stops mid-interval
//! shows in that interval's summary; one missing for a whole interval is not reported.
//!
//! What a path sends is split by who reads it. Each of the agent's MoQ publishers reads a path of its own pulling the
//! path it publishes (`ctv_agent_gateway::builders::publish_path`), all of it for as long as it runs, so what those
//! paths' readers read is the published path's publisher egress, and everything else it sends, to any other reader, its
//! LAN egress. (A publisher's own path is not one the spec names, so it is not reported itself.) What actually reaches
//! the relay is the relay's to count ([`crate::relay_traffic`]). Per-session and per-protocol samples are not shipped.
//!
//! A path is pulled from its source only while it is read, so whether it is ready means nothing without whether it was
//! read: `path.read` says so, sample by sample. A publisher's connection coming or going between two reads is an event
//! about the path's exposure (`publisher.connected`, `publisher.dropped`), since its rate alone doesn't say it
//! restarted.
//!
//! Reading the page, and the rates between two reads, are shared with the program MediaMTX's reports
//! (`ctv_mediamtx::metrics_page`).

use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use async_trait::async_trait;
use conservationtv_agent_sdk::versions::system_get_v3::SystemMetricsRuntime;
use conservationtv_agent_sdk::versions::system_spec_v3::{SystemMetrics, SystemMetricsPathsItem};
use conservationtv_schema::reports::metrics::path as metric;
use conservationtv_schema::reports::{Metric, SubjectKind, subject};
use ctv_agent_core::reporting::{
    Dimensions, IntervalSamples, Journal, Monitor, SampledStatus, Sampler, SeriesTarget, add_rate,
};
use ctv_agent_core::{Cancel, Ctx, Runtime};
use ctv_agent_gateway::GatewaySetup;
use ctv_agent_gateway::builders::published_from;
use ctv_mediamtx::metrics_page::{PathReading, Read, publisher_rates, read_metrics_page};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::mapped;

/// How often MediaMTX's metrics page is read, at most: the samples each interval's summaries are made from.
const SAMPLE_INTERVAL: Duration = Duration::from_secs(5);

/// The shortest interval a spec may report at.
const MIN_INTERVAL_MS: f64 = 1_000.0;

/// The metrics a path is sampled for, every one of them 0 once it has stopped.
const PATH_METRICS: [Metric; 7] = [
    metric::READY,
    metric::READERS,
    metric::READ,
    metric::INGEST_BITRATE,
    metric::LAN_EGRESS_BITRATE,
    metric::PUBLISHER_EGRESS_BITRATE,
    metric::INGEST_FRAME_ERRORS,
];

/// The time between two reads, and how fast each path sent its publishers over it.
struct MovedSince {
    seconds: f64,
    to_publishers: BTreeMap<String, f64>,
}

/// None for the first read, which has nothing to move from.
fn moved_since(read: &Read, previous: Option<&Read>) -> Option<MovedSince> {
    let previous = previous?;
    let seconds = (read.at - previous.at) / 1000.0;
    Some(MovedSince {
        seconds,
        to_publishers: publisher_rates(read, previous, seconds),
    })
}

/// Sample what a path sent between two reads, split by who read it: its publishers' rate, and the rest of its total,
/// the LAN. A total that went back gives neither, as a reset.
fn add_egress(
    samples: &mut IntervalSamples,
    path: &str,
    reading: &PathReading,
    before: &PathReading,
    since: &MovedSince,
) {
    let moved = reading.outbound_bytes - before.outbound_bytes;
    if moved < 0.0 {
        return;
    }
    let total = moved * 8.0 / since.seconds;
    let publishers = since.to_publishers.get(path).copied().unwrap_or(0.0);
    samples.add(
        path,
        metric::PUBLISHER_EGRESS_BITRATE,
        publishers.min(total),
    );
    samples.add(
        path,
        metric::LAN_EGRESS_BITRATE,
        (total - publishers).max(0.0),
    );
}

/// The samples of `metric` in `path`'s series, made if there are none yet.
fn values<'a>(samples: &'a mut IntervalSamples, path: &str, metric: Metric) -> &'a mut Vec<f64> {
    let series = samples.series.entry(path.to_owned()).or_default();
    &mut series
        .entry(metric.name)
        .or_insert_with(|| (metric, Vec::new()))
        .1
}

/// Sample how fast a path's counters moved since the previous read had it.
fn add_rates(
    samples: &mut IntervalSamples,
    path: &str,
    reading: &PathReading,
    before: &PathReading,
    since: &MovedSince,
) {
    let ingest = values(samples, path, metric::INGEST_BITRATE);
    add_rate(
        ingest,
        reading.inbound_bytes,
        before.inbound_bytes,
        since.seconds,
        8.0,
    );
    add_egress(samples, path, reading, before, since);
    let errors = values(samples, path, metric::INGEST_FRAME_ERRORS);
    add_rate(
        errors,
        reading.frames_in_error,
        before.frames_in_error,
        since.seconds,
        1.0,
    );
}

/// Sample a path missing from a read: it has stopped, so nothing is ready, read or flowing.
fn add_stopped(samples: &mut IntervalSamples, path: &str) {
    for metric in PATH_METRICS {
        samples.add(path, metric, 0.0);
    }
}

/// Each path's target, by name, or none when the spec names no paths and MediaMTX serves any: then a path's metrics are
/// about the agent's device, with the path as a dimension.
type PathIndex = Option<BTreeMap<String, SeriesTarget>>;

fn path_index_of(paths: &[SystemMetricsPathsItem]) -> PathIndex {
    if paths.is_empty() {
        return None;
    }
    let index = paths
        .iter()
        .map(|path| {
            let target = SeriesTarget {
                subject_id: Some(subject(SubjectKind::Exposure, &path.exposure_id)),
                dimensions: Dimensions::new(),
            };
            (path.name.clone(), target)
        })
        .collect();
    Some(index)
}

/// A path the spec names is reported about its exposure; with no spec paths, any is about the device.
fn target_of(index: &PathIndex, path: &str) -> Option<SeriesTarget> {
    match index {
        None => Some(SeriesTarget {
            subject_id: None,
            dimensions: Dimensions::from([("path".to_owned(), path.to_owned())]),
        }),
        Some(index) => index.get(path).cloned(),
    }
}

/// What reading the metrics page adds to its sampler's status.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricsReads {
    pub interval_ms: Option<f64>,
    /// ISO 8601.
    pub last_scraped_at: Option<String>,
    /// How many samples the last read found.
    pub samples: usize,
}

/// Where the metrics page is now, asked at each read: MediaMTX may be started on another port.
pub type MetricsUrl = Box<dyn Fn() -> String + Send + Sync>;

struct MetricsState {
    /// The last read, for the rates the next one moves at.
    previous: Option<Read>,
    /// What each path's metrics are about, from the spec.
    index: PathIndex,
}

/// The sampler's monitor: reads the page into each path's samples.
struct MetricsMonitor {
    url: MetricsUrl,
    http: reqwest::Client,
    journal: Journal,
    state: Mutex<MetricsState>,
    sampler: OnceLock<Weak<Sampler<MetricsReads>>>,
}

impl MetricsMonitor {
    fn sampler(&self) -> Option<Arc<Sampler<MetricsReads>>> {
        self.sampler.get()?.upgrade()
    }

    /// Add a read's samples to each path's interval, and keep it for the next read's rates.
    fn record(&self, samples: &mut IntervalSamples, read: Read) {
        let mut state = self.state.lock();
        let previous = state.previous.take();
        let since = moved_since(&read, previous.as_ref());
        // A path seen this interval but missing from the read has stopped.
        let stopped: Vec<String> = samples
            .series
            .keys()
            .filter(|path| !read.paths.contains_key(*path))
            .cloned()
            .collect();
        for path in stopped {
            add_stopped(samples, &path);
        }
        for (path, reading) in &read.paths {
            // A path in the read samples its state and readers, and its rates when the previous read had it too.
            samples.add(
                path,
                metric::READY,
                if reading.ready > 0.0 { 1.0 } else { 0.0 },
            );
            samples.add(path, metric::READERS, reading.readers);
            samples.add(
                path,
                metric::READ,
                if reading.readers > 0.0 { 1.0 } else { 0.0 },
            );
            let before = previous
                .as_ref()
                .and_then(|previous| previous.paths.get(path));
            if let (Some(since), Some(before)) = (&since, before) {
                add_rates(samples, path, reading, before, since);
            }
        }
        if let Some(previous) = &previous {
            self.journal_publishers(&state.index, &read, previous);
        }
        state.previous = Some(read);
    }

    /// Say which publishers' connections came or went since the previous read, each about its path's exposure.
    fn journal_publishers(&self, index: &PathIndex, read: &Read, previous: &Read) {
        for (id, publisher) in &read.publishers {
            if !previous.publishers.contains_key(id) {
                self.journal_publisher(index, "publisher.connected", &publisher.path);
            }
        }
        for (id, publisher) in &previous.publishers {
            if !read.publishers.contains_key(id) {
                self.journal_publisher(index, "publisher.dropped", &publisher.path);
            }
        }
    }

    fn journal_publisher(&self, index: &PathIndex, kind: &str, path: &str) {
        let Some(target) = target_of(index, path) else {
            return;
        };
        let mut data = serde_json::Map::new();
        data.insert("path".to_owned(), path.into());
        for (name, value) in target.dimensions {
            data.insert(name, value.into());
        }
        self.journal.event(kind, data, target.subject_id);
    }
}

impl Monitor for MetricsMonitor {
    /// Read the metrics page into each path's samples. A failed read fails, for the status, and is skipped.
    fn sample<'a>(&'a self, samples: &'a mut IntervalSamples) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let url = (self.url)();
            let publisher_paths = |path: &str| published_from(path).map(str::to_owned);
            let page = read_metrics_page(&self.http, &url, &publisher_paths).await?;
            let at = chrono::DateTime::from_timestamp_millis(page.read.at as i64)
                .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            self.record(samples, page.read);
            if let Some(sampler) = self.sampler() {
                sampler.update(|reads| {
                    reads.last_scraped_at = at;
                    reads.samples = page.samples;
                });
            }
            Ok(())
        })
    }

    fn target(&self, key: &str) -> Option<SeriesTarget> {
        target_of(&self.state.lock().index, key)
    }
}

/// Reads MediaMTX's metrics page every few seconds, and submits each path's summary to the studio API per interval.
pub struct MetricsRuntime {
    monitor: Arc<MetricsMonitor>,
    sampler: Arc<Sampler<MetricsReads>>,
    status: watch::Receiver<SystemMetricsRuntime>,
    mapping: JoinHandle<()>,
    /// The interval the sampler runs at, while it runs.
    interval_ms: Mutex<f64>,
}

impl MetricsRuntime {
    /// Reading the gateway MediaMTX's metrics page, wherever it listens at each read.
    pub fn new(ctx: &Ctx, setup: &GatewaySetup) -> Self {
        let listening = setup.listening.clone();
        Self::with_url(ctx, Box::new(move || listening.reach().metrics))
    }

    /// Reading the metrics page at `url`, such as `http://127.0.0.1:9998/metrics`, asked at each read.
    pub fn with_url(ctx: &Ctx, url: MetricsUrl) -> Self {
        let monitor = Arc::new(MetricsMonitor {
            url,
            http: reqwest::Client::new(),
            journal: ctx.journal.clone(),
            state: Mutex::new(MetricsState {
                previous: None,
                index: None,
            }),
            sampler: OnceLock::new(),
        });
        let sampler = Arc::new(Sampler::new(
            &ctx.reporter,
            monitor.clone(),
            MetricsReads::default(),
        ));
        let _ = monitor.sampler.set(Arc::downgrade(&sampler));
        // Whichever of the agent's monitors asks first, the device the reports are about shows once it is known.
        let reporter = ctx.reporter.clone();
        let (status, mapping) = mapped(
            sampler.status(),
            move |status: &SampledStatus<MetricsReads>| SystemMetricsRuntime {
                interval_ms: status.extra.interval_ms,
                last_error: status.sampler.last_error.clone(),
                last_scraped_at: status.extra.last_scraped_at.clone(),
                last_submitted_at: status.sampler.last_submitted_at.clone(),
                pending: status.sampler.pending as f64,
                running: status.sampler.running,
                samples: status.extra.samples as f64,
                subject_id: reporter.subject_id(),
                submitted: status.sampler.submitted as f64,
            },
        );
        Self {
            monitor,
            sampler,
            status,
            mapping,
            interval_ms: Mutex::new(0.0),
        }
    }

    /// Read every few seconds, and report every `interval_ms`, from now on.
    fn start(&self, interval_ms: f64) {
        self.monitor.state.lock().previous = None;
        *self.interval_ms.lock() = interval_ms;
        let report = Duration::from_millis(interval_ms as u64);
        self.sampler.start(SAMPLE_INTERVAL.min(report), report);
        self.sampler
            .update(|reads| reads.interval_ms = Some(interval_ms));
    }
}

#[async_trait]
impl Runtime for MetricsRuntime {
    type Spec = SystemMetrics;
    type Status = SystemMetricsRuntime;

    fn status(&self) -> watch::Receiver<SystemMetricsRuntime> {
        self.status.clone()
    }

    /// Report each path's metrics about what the spec says it delivers, from the next report on, including this
    /// interval's. Only a changed interval starts reading afresh, so new paths keep the samples taken so far. Accepted
    /// as soon as the timer is set; whether MediaMTX is up shows in each read.
    async fn execute(&self, spec: SystemMetrics, _cancel: Cancel) -> anyhow::Result<()> {
        anyhow::ensure!(
            spec.interval_ms.is_finite()
                && spec.interval_ms >= MIN_INTERVAL_MS
                && spec.interval_ms.fract() == 0.0,
            "The metrics interval must be a whole number of milliseconds, at least {MIN_INTERVAL_MS}"
        );
        let mut names = std::collections::HashSet::new();
        let mut exposures = std::collections::HashSet::new();
        for path in &spec.paths {
            anyhow::ensure!(names.insert(&path.name), "Path names must be unique");
            anyhow::ensure!(
                exposures.insert(&path.exposure_id),
                "Each path must deliver a different exposure"
            );
        }
        self.monitor.state.lock().index = path_index_of(&spec.paths);
        let current = *self.interval_ms.lock();
        if !self.sampler.running() || spec.interval_ms != current {
            self.start(spec.interval_ms);
        }
        Ok(())
    }

    /// Stop reading, and drop what was not submitted. Safe when it never started.
    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        self.monitor.state.lock().previous = None;
        self.sampler.stop();
        self.sampler.update(|reads| reads.interval_ms = None);
        Ok(())
    }

    /// Stop the timer for good when the agent stops.
    async fn dispose(&self) {
        self.sampler.stop();
    }
}

impl Drop for MetricsRuntime {
    fn drop(&mut self) {
        self.mapping.abort();
    }
}
