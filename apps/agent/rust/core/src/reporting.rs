//! Reports to the studio API (`reports.submit`, signed as the device) and the agent's log tail: the TypeScript agent's
//! reporting/ (reporter.ts, sampler.ts, journal.ts, log-tail.ts, events.ts).
//!
//! - [`Reporter`]: one per agent; asks `whoami.get` who the device is once, and sends everything the agent reports
//!   about it, unless told another subject, in one batch a look, as often as there is news (crate::cadence). Each
//!   monitor takes a [`MetricQueue`] of its own from it.
//! - [`Sampler`]: samples a monitor on a timer and queues each series' summary per interval.
//! - [`Journal`]: events and the agent's own warnings and errors, sent with the next look.
//! - [`LogTail`]: the latest log lines, followed over the agent API.
//! - [`layer`]: the `tracing` layer that feeds the journal and the log tail from the agent's logging.
//! - [`journal_system`]: the system's status changes as events in the journal.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use conservationtv_schema::reports::Metric;
use conservationtv_studio_sdk::versions::reports_submit_v1::{
    ReportSubmitV1Params, ReportSubmitV1ReportsItem,
};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;

pub use crate::cadence::REPORT_INTERVAL;
use crate::cadence::{Cadence, Observed, QUIET_INTERVAL, series_key};
use crate::converge::Cancel;

/// Metric dimensions, such as a load average's window.
pub type Dimensions = BTreeMap<String, String>;

/// What a reporter saw of a metric over an interval.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Summary {
    pub min: f64,
    pub max: f64,
    pub avg: f64,
    pub last: f64,
    pub count: u32,
}

/// Samples taken over an interval, in order, as a summary; `None` when there are none.
pub fn summarise(samples: &[f64]) -> Option<Summary> {
    let last = *samples.last()?;
    let min = samples.iter().copied().fold(f64::INFINITY, f64::min);
    let max = samples.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let avg = (samples.iter().sum::<f64>() / samples.len() as f64).clamp(min, max);
    Some(Summary {
        min,
        max,
        avg,
        last,
        count: samples.len() as u32,
    })
}

/// Summaries of consecutive intervals, oldest first, as one: the least and greatest, the mean weighted by samples, the
/// newest's last, and every sample counted. None without any.
pub fn merge_summaries(summaries: &[Summary]) -> Option<Summary> {
    let last = summaries.last()?.last;
    let count: u32 = summaries.iter().map(|summary| summary.count).sum();
    let total: f64 = summaries
        .iter()
        .map(|summary| summary.avg * f64::from(summary.count))
        .sum();
    let min = summaries
        .iter()
        .map(|summary| summary.min)
        .fold(f64::INFINITY, f64::min);
    let max = summaries
        .iter()
        .map(|summary| summary.max)
        .fold(f64::NEG_INFINITY, f64::max);
    // As in `summarise`: a mean can land a rounding error outside its samples.
    let avg = if count == 0 {
        last
    } else {
        (total / f64::from(count)).clamp(min, max)
    };
    Some(Summary {
        min,
        max,
        avg,
        last,
        count,
    })
}

/// One metric's value as the studio API takes it: a sample (`value`) or a summary of an interval's samples.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricPayload {
    pub name: String,
    pub unit: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<Summary>,
    #[serde(default)]
    pub dimensions: Dimensions,
}

/// One sample of a metric from the catalogue.
pub fn gauge(metric: Metric, value: f64, dimensions: Dimensions) -> MetricPayload {
    MetricPayload {
        name: metric.name.to_owned(),
        unit: metric.unit.to_owned(),
        value: Some(value),
        summary: None,
        dimensions,
    }
}

/// The samples of a metric taken over an interval, as one point; `None` without samples.
pub fn summary(metric: Metric, samples: &[f64], dimensions: Dimensions) -> Option<MetricPayload> {
    Some(MetricPayload {
        name: metric.name.to_owned(),
        unit: metric.unit.to_owned(),
        value: None,
        summary: Some(summarise(samples)?),
        dimensions,
    })
}

/// What a submission achieved.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Submission {
    pub accepted: u64,
    /// ISO 8601.
    pub submitted_at: String,
}

/// The most reports one submission carries, as the studio API accepts.
const MAX_BATCH_REPORTS: usize = 1000;

/// The most metrics a queue holds: a quiet minute's summaries of a full batch an interval, the oldest dropped beyond.
const MAX_QUEUED: usize = 5 * MAX_BATCH_REPORTS;

/// A report of any kind not yet accepted, as the studio API takes it: `metric`, `event` or `log`, with its kind's
/// payload. Without a subject it is about the device, known on submission.
#[derive(Debug, Clone, PartialEq)]
pub struct PendingReport {
    pub kind: &'static str,
    pub subject_id: Option<String>,
    /// ISO 8601.
    pub observed_at: String,
    pub payload: Value,
}

/// A pending report as `reports.submit` takes it: about `device` unless it names its subject. Its payload is checked
/// against its kind's here, as the studio API would.
fn report_item(report: &PendingReport, device: &str) -> anyhow::Result<ReportSubmitV1ReportsItem> {
    let subject_id = report.subject_id.as_deref().unwrap_or(device).parse()?;
    let observed_at = chrono::DateTime::parse_from_rfc3339(&report.observed_at)?.to_utc();
    let payload = report.payload.clone();
    Ok(match report.kind {
        "metric" => ReportSubmitV1ReportsItem::Metric {
            observed_at,
            payload: serde_json::from_value(payload)?,
            subject_id,
        },
        "event" => ReportSubmitV1ReportsItem::Event {
            observed_at,
            payload: serde_json::from_value(payload)?,
            subject_id,
        },
        "log" => ReportSubmitV1ReportsItem::Log {
            observed_at,
            payload: serde_json::from_value(payload)?,
            subject_id,
        },
        other => anyhow::bail!("no report kind {other}"),
    })
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn describe(error: &anyhow::Error) -> String {
    format!("{error:#}")
}

/// Something that holds reports for the reporter to send: a monitor's queue, or the journal.
pub trait ReportSource: Send + Sync {
    /// What it holds, oldest first, each numbered by the reporter. It keeps them until told they were accepted.
    fn held(&self) -> Vec<(u64, PendingReport)>;
    /// Those of `sent` it held were accepted, by `submission`.
    fn accepted(&self, sent: &HashSet<u64>, submission: &Submission);
    /// A batch with some of what it held failed, and why.
    fn failed(&self, reason: &str);
}

/// What a monitor is told of its queue's metrics.
pub trait QueueListener: Send + Sync {
    /// `submission.accepted` of them were.
    fn accepted(&self, submission: &Submission);
    /// A batch they were in failed, and why; they are kept for the next.
    fn failed(&self, reason: &str);
}

/// A report to send, and the pending reports it stands for: itself, or the summaries merged into it.
struct Outgoing {
    report: PendingReport,
    covers: Vec<u64>,
}

/// What the reporter keeps between looks.
struct Looking {
    cadence: Cadence,
    /// The metrics the cadence has been shown, of those still held.
    shown: HashSet<u64>,
    /// When a batch was last accepted, in milliseconds since the epoch.
    last_sent_at: f64,
}

struct ReporterInner {
    studio: conservationtv_studio_sdk::Client,
    /// `device:<id>`, once asked.
    subject_id: Mutex<Option<String>>,
    /// The ask for the device under way, which every submission meanwhile waits on.
    asking: tokio::sync::Mutex<()>,
    /// Numbers every report held, so a batch drops only what it sent.
    next: AtomicU64,
    sources: Mutex<Vec<Weak<dyn ReportSource>>>,
    /// The look under way, which a look meanwhile waits for.
    looking: tokio::sync::Mutex<Looking>,
    /// Whether everything is to be sent at the next look, news or not.
    renewing: AtomicBool,
    timer: Mutex<Option<Cancel>>,
}

/// Sends everything the agent reports to the studio API, as its device, in one batch a look.
///
/// The agent knows only its key, so it asks the studio API who it is (`whoami.get`) before its first submission, and
/// again until it gets an answer. It looks every [`REPORT_INTERVAL`] at what its monitors' queues and the journal hold,
/// and sends it all together, or holds it for the next look. How often it sends is by whether there is news
/// (crate::cadence):
///
/// - while something the agent measures is news, every look: each summary as its monitor made it;
/// - whenever the journal has something, that look: an event or a log is news of its own;
/// - otherwise every [`QUIET_INTERVAL`], and when the controller hears the agent again ([`Reporter::renew`]): each
///   series' summaries since the last batch merged into one, which says the same of that time as they did of its
///   parts, less when within it.
///
/// A batch that fails is kept and sent with the next look, each queue dropping its oldest beyond [`MAX_QUEUED`]. The API
/// does not deduplicate events or logs, so a batch that failed after being stored may store them twice: these are
/// cheap operational signals, and losing a gap is worse.
#[derive(Clone)]
pub struct Reporter {
    inner: Arc<ReporterInner>,
}

impl Reporter {
    /// A reporter submitting with `studio`, which is signed as the device.
    pub fn new(studio: conservationtv_studio_sdk::Client) -> Self {
        Self {
            inner: Arc::new(ReporterInner {
                studio,
                subject_id: Mutex::new(None),
                asking: tokio::sync::Mutex::new(()),
                next: AtomicU64::new(0),
                sources: Mutex::new(Vec::new()),
                looking: tokio::sync::Mutex::new(Looking {
                    cadence: Cadence::default(),
                    shown: HashSet::new(),
                    last_sent_at: 0.0,
                }),
                renewing: AtomicBool::new(false),
                timer: Mutex::new(None),
            }),
        }
    }

    /// `device:<id>`, once the studio API has said which device the agent is.
    pub fn subject_id(&self) -> Option<String> {
        self.inner.subject_id.lock().clone()
    }

    /// Send everything at the next look, whether or not any of it is news: the organisation's controller has only now
    /// heard the agent again (the agent's system/controller.rs), and what the agent reported holds only while it is
    /// heard, so it may all have been ended.
    pub fn renew(&self) {
        self.inner.renewing.store(true, Ordering::SeqCst);
    }

    /// A queue of a monitor's own, sent with everything else.
    pub fn queue(&self) -> MetricQueue {
        let inner = Arc::new(QueueInner {
            reporter: Arc::downgrade(&self.inner),
            pending: Mutex::new(Vec::new()),
            listener: Mutex::new(None),
        });
        self.add(inner.clone());
        MetricQueue { inner }
    }

    /// Sends what `source` holds with everything else, for as long as it is kept.
    fn add(&self, source: Arc<dyn ReportSource>) {
        let mut sources = self.inner.sources.lock();
        sources.retain(|source| source.strong_count() > 0);
        sources.push(Arc::downgrade(&source));
    }

    /// Starts looking at what there is to send, every report interval, until stopped or `cancel` is.
    pub fn start(&self, cancel: &Cancel) {
        let timer = {
            let mut timer = self.inner.timer.lock();
            if timer.is_some() {
                return;
            }
            let child = cancel.child_token();
            *timer = Some(child.clone());
            child
        };
        let reporter = self.clone();
        tokio::spawn(async move {
            let start = tokio::time::Instant::now() + REPORT_INTERVAL;
            let mut ticks = tokio::time::interval_at(start, REPORT_INTERVAL);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = ticks.tick() => reporter.look(false).await,
                    () = timer.cancelled() => return,
                }
            }
        });
    }

    /// Stops looking, and sends what is held one last time.
    pub async fn stop(&self) {
        let timer = self.inner.timer.lock().take();
        if let Some(timer) = timer {
            timer.cancel();
        }
        self.look(true).await;
    }

    fn sources(&self) -> Vec<Arc<dyn ReportSource>> {
        self.inner
            .sources
            .lock()
            .iter()
            .filter_map(Weak::upgrade)
            .collect()
    }

    /// Shows the cadence what is new, then sends everything held if it is due. A batch that fails is said to every
    /// source, and kept by them for the next look. It never fails.
    async fn look(&self, last: bool) {
        let mut looking = self.inner.looking.lock().await;
        let now = chrono::Utc::now().timestamp_millis() as f64;
        let sources = self.sources();
        let held: Vec<(u64, PendingReport)> =
            sources.iter().flat_map(|source| source.held()).collect();
        let metrics: Vec<&(u64, PendingReport)> = held
            .iter()
            .filter(|(_, report)| report.kind == "metric")
            .collect();
        let fresh: Vec<Observed> = metrics
            .iter()
            .filter(|(id, _)| !looking.shown.contains(id))
            .filter_map(|(_, report)| observed(report))
            .collect();
        looking.shown = metrics.iter().map(|(id, _)| *id).collect();
        let own = self.subject_id();
        looking.cadence.observe(fresh, own.as_deref(), now);
        let news = looking.cadence.news(now);
        let said = held.len() > metrics.len();
        let renewing = self.inner.renewing.load(Ordering::SeqCst);
        let quiet = renewing
            || now - looking.last_sent_at
                >= (QUIET_INTERVAL - REPORT_INTERVAL / 2).as_millis() as f64;
        if !(last || news || said || quiet) || held.is_empty() {
            return;
        }
        let mut outgoing: Vec<Outgoing> = held
            .iter()
            .filter(|(_, report)| report.kind != "metric")
            .map(|(id, report)| Outgoing {
                report: report.clone(),
                covers: vec![*id],
            })
            .collect();
        if news {
            outgoing.extend(metrics.iter().map(|(id, report)| Outgoing {
                report: report.clone(),
                covers: vec![*id],
            }));
        } else {
            outgoing.extend(merged_by_series(&metrics));
        }
        match self.submit(&sources, outgoing).await {
            Ok(()) => {
                looking.last_sent_at = now;
                if renewing {
                    self.inner.renewing.store(false, Ordering::SeqCst);
                }
            }
            Err(error) => {
                let reason = describe(&error);
                for source in &sources {
                    source.failed(&reason);
                }
            }
        }
    }

    /// Submits `outgoing` in batches the studio API accepts, telling the sources what was accepted. Fails if one
    /// does.
    async fn submit(
        &self,
        sources: &[Arc<dyn ReportSource>],
        outgoing: Vec<Outgoing>,
    ) -> anyhow::Result<()> {
        for batch in outgoing.chunks(MAX_BATCH_REPORTS) {
            let reports: Vec<PendingReport> =
                batch.iter().map(|each| each.report.clone()).collect();
            let submission = self.send(&reports).await?;
            let sent: HashSet<u64> = batch
                .iter()
                .flat_map(|each| each.covers.iter().copied())
                .collect();
            for source in sources {
                source.accepted(&sent, &submission);
            }
        }
        Ok(())
    }

    /// Submits reports of any kind, those without a subject about the device; what the studio API accepted.
    async fn send(&self, pending: &[PendingReport]) -> anyhow::Result<Submission> {
        let device = self.connect().await?;
        let reports = pending
            .iter()
            .map(|report| report_item(report, &device))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let params = ReportSubmitV1Params::new(reports);
        let api = self.inner.studio.reports();
        let submit = api.submit();
        let result = submit.v1(params).await?;
        Ok(Submission {
            accepted: result.accepted.max(0.0) as u64,
            submitted_at: now_iso(),
        })
    }

    /// The device's subject, asked for once, by whichever submits first, and kept; a failed ask is asked again next.
    async fn connect(&self) -> anyhow::Result<String> {
        if let Some(subject) = self.subject_id() {
            return Ok(subject);
        }
        let _asking = self.inner.asking.lock().await;
        if let Some(subject) = self.subject_id() {
            return Ok(subject);
        }
        let studio = &self.inner.studio;
        let device = studio.whoami().get().v1().await?;
        let subject = conservationtv_schema::reports::device_subject(&device.id);
        *self.inner.subject_id.lock() = Some(subject.clone());
        Ok(subject)
    }
}

/// A pending metric as the cadence is shown it: a single value is a summary of one sample.
fn observed(report: &PendingReport) -> Option<Observed> {
    let payload: MetricPayload = serde_json::from_value(report.payload.clone()).ok()?;
    let at = chrono::DateTime::parse_from_rfc3339(&report.observed_at).ok()?;
    let summary = payload_summary(&payload)?;
    Some(Observed {
        subject_id: report.subject_id.clone(),
        at: at.timestamp_millis() as f64,
        name: payload.name,
        unit: payload.unit,
        dimensions: payload.dimensions,
        summary,
    })
}

/// A metric's summary: a single value is a summary of one sample.
fn payload_summary(payload: &MetricPayload) -> Option<Summary> {
    payload.summary.or_else(|| {
        payload.value.map(|value| Summary {
            min: value,
            max: value,
            avg: value,
            last: value,
            count: 1,
        })
    })
}

/// One report for each of `metrics`' series: its summaries merged, as of the newest. A metric whose payload can't be
/// read is sent as it is.
fn merged_by_series(metrics: &[&(u64, PendingReport)]) -> Vec<Outgoing> {
    let mut series: BTreeMap<String, Vec<(u64, &PendingReport, MetricPayload)>> = BTreeMap::new();
    let mut outgoing = Vec::new();
    for (id, report) in metrics.iter().map(|each| (each.0, &each.1)) {
        let Ok(payload) = serde_json::from_value::<MetricPayload>(report.payload.clone()) else {
            outgoing.push(Outgoing {
                report: report.clone(),
                covers: vec![id],
            });
            continue;
        };
        let subject = report.subject_id.clone().unwrap_or_default();
        let key = format!(
            "{subject} {}",
            series_key(&payload.name, &payload.unit, &payload.dimensions)
        );
        series.entry(key).or_default().push((id, report, payload));
    }
    for mut points in series.into_values() {
        let covers: Vec<u64> = points.iter().map(|(id, _, _)| *id).collect();
        if points.len() == 1 {
            let (_, report, _) = &points[0];
            outgoing.push(Outgoing {
                report: (*report).clone(),
                covers,
            });
            continue;
        }
        // Oldest first: an ISO 8601 time in one format sorts as it reads.
        points.sort_by(|a, b| a.1.observed_at.cmp(&b.1.observed_at));
        let summaries: Vec<Summary> = points
            .iter()
            .filter_map(|(_, _, payload)| payload_summary(payload))
            .collect();
        let Some((_, newest, payload)) = points.last() else {
            continue;
        };
        let merged = MetricPayload {
            name: payload.name.clone(),
            unit: payload.unit.clone(),
            value: None,
            summary: merge_summaries(&summaries),
            dimensions: payload.dimensions.clone(),
        };
        outgoing.push(Outgoing {
            report: PendingReport {
                payload: serde_json::to_value(&merged).unwrap_or(Value::Null),
                ..(*newest).clone()
            },
            covers,
        });
    }
    outgoing
}

struct QueueInner {
    reporter: Weak<ReporterInner>,
    /// Each pending metric, numbered by the reporter.
    pending: Mutex<Vec<(u64, PendingReport)>>,
    listener: Mutex<Option<Weak<dyn QueueListener>>>,
}

impl QueueInner {
    fn listener(&self) -> Option<Arc<dyn QueueListener>> {
        self.listener.lock().as_ref().and_then(Weak::upgrade)
    }
}

impl ReportSource for QueueInner {
    fn held(&self) -> Vec<(u64, PendingReport)> {
        self.pending.lock().clone()
    }

    /// Keeps only what wasn't sent, and says how many were; a clear meanwhile has dropped everything already.
    fn accepted(&self, sent: &HashSet<u64>, submission: &Submission) {
        let accepted = {
            let mut pending = self.pending.lock();
            let before = pending.len();
            pending.retain(|(id, _)| !sent.contains(id));
            before - pending.len()
        };
        if accepted > 0
            && let Some(listener) = self.listener()
        {
            listener.accepted(&Submission {
                accepted: accepted as u64,
                submitted_at: submission.submitted_at.clone(),
            });
        }
    }

    fn failed(&self, reason: &str) {
        if !self.pending.lock().is_empty()
            && let Some(listener) = self.listener()
        {
            listener.failed(reason);
        }
    }
}

/// One monitor's metrics, queued for the agent's reporter to send. Each queue keeps its own, so one monitor stopping
/// never drops another's metrics, and what a monitor says is pending, or was accepted, is only its own.
#[derive(Clone)]
pub struct MetricQueue {
    inner: Arc<QueueInner>,
}

impl MetricQueue {
    /// Metrics queued but not yet accepted.
    pub fn queued(&self) -> usize {
        self.inner.pending.lock().len()
    }

    /// Tells `listener` what becomes of the queue's metrics, for as long as it is kept.
    pub fn listen(&self, listener: Weak<dyn QueueListener>) {
        *self.inner.listener.lock() = Some(listener);
    }

    /// Queues `metrics`, observed at `observed_at` (ISO 8601) and about `subject_id`, or the device without one. Drops
    /// the oldest beyond [`MAX_QUEUED`].
    pub fn queue(
        &self,
        observed_at: String,
        metrics: Vec<MetricPayload>,
        subject_id: Option<String>,
    ) {
        let Some(reporter) = self.inner.reporter.upgrade() else {
            return;
        };
        let mut pending = self.inner.pending.lock();
        for metric in metrics {
            let id = reporter.next.fetch_add(1, Ordering::Relaxed);
            let payload = serde_json::to_value(&metric).unwrap_or(Value::Null);
            let report = PendingReport {
                kind: "metric",
                subject_id: subject_id.clone(),
                observed_at: observed_at.clone(),
                payload,
            };
            pending.push((id, report));
        }
        let excess = pending.len().saturating_sub(MAX_QUEUED);
        pending.drain(..excess);
    }

    /// Drops what was not sent.
    pub fn clear(&self) {
        self.inner.pending.lock().clear();
    }
}

/// What every sampler's status says, beside what its monitor adds (flattened into the same object).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplerStatus {
    pub running: bool,
    pub pending: usize,
    pub submitted: u64,
    pub last_submitted_at: Option<String>,
    pub last_error: Option<String>,
}

impl SamplerStatus {
    pub const STOPPED: Self = Self {
        running: false,
        pending: 0,
        submitted: 0,
        last_submitted_at: None,
        last_error: None,
    };
}

/// A sampler's status with its monitor's own fields, as one JSON object.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SampledStatus<Extra> {
    #[serde(flatten)]
    pub sampler: SamplerStatus,
    #[serde(flatten)]
    pub extra: Extra,
}

/// One interval's samples so far: each metric's, by the series (usually its subject) they are of.
#[derive(Debug, Default, Clone)]
pub struct IntervalSamples {
    pub series: BTreeMap<String, BTreeMap<&'static str, (Metric, Vec<f64>)>>,
}

impl IntervalSamples {
    /// Adds one sample of `metric` to the series `key`.
    pub fn add(&mut self, key: &str, metric: Metric, value: f64) {
        let series = self.series.entry(key.to_owned()).or_default();
        series
            .entry(metric.name)
            .or_insert_with(|| (metric, Vec::new()))
            .1
            .push(value);
    }

    /// The series `key`'s summary of every metric it has samples of, with `dimensions`.
    pub fn summaries(&self, key: &str, dimensions: &Dimensions) -> Vec<MetricPayload> {
        let Some(metrics) = self.series.get(key) else {
            return Vec::new();
        };
        metrics
            .values()
            .filter_map(|(metric, values)| summary(*metric, values, dimensions.clone()))
            .collect()
    }
}

/// Samples how fast a running total moved between two reads, a second, times `scale`. A total that went back was
/// reset, as on a restart, so that read gives no rate.
pub fn add_rate(into: &mut Vec<f64>, current: f64, previous: f64, seconds: f64, scale: f64) {
    let moved = current - previous;
    if moved >= 0.0 && seconds > 0.0 {
        into.push(moved * scale / seconds);
    }
}

/// What a series' summaries are about: a subject (the device without one), and their dimensions.
#[derive(Debug, Clone, Default)]
pub struct SeriesTarget {
    pub subject_id: Option<String>,
    pub dimensions: Dimensions,
}

/// What a monitor gives its sampler: how to take one sample (an error is the status's `lastError`, and adds
/// nothing), and what a series' key is about (`None` to leave it out; without it, the key is the subject).
pub trait Monitor: Send + Sync + 'static {
    fn sample<'a>(&'a self, samples: &'a mut IntervalSamples) -> BoxFuture<'a, anyhow::Result<()>>;
    fn target(&self, key: &str) -> Option<SeriesTarget> {
        Some(SeriesTarget {
            subject_id: Some(key.to_owned()),
            dimensions: Dimensions::new(),
        })
    }
}

struct SamplerState<Extra> {
    own: SamplerStatus,
    extra: Extra,
    task: Option<JoinHandle<()>>,
}

struct SamplerInner<Extra> {
    queue: MetricQueue,
    monitor: Arc<dyn Monitor>,
    status: watch::Sender<SampledStatus<Extra>>,
    state: Mutex<SamplerState<Extra>>,
}

/// Samples a monitor every `sample`, and queues each series' summary every `report` (sampler.ts):
///
/// 1. every `sample`, it takes a sample into the interval's series. A sample still under way when the next is due
///    skips that one;
/// 2. the sample that ends an interval, within half a sample of `report` so timer jitter never stretches it by a whole
///    sample, starts the next interval and queues each series' summary, about the subject its key says, for the
///    reporter to send with its next look; its status says what became of them.
///
/// A sample that fails says so in the status, and adds nothing: a gap, not zeroes.
pub struct Sampler<Extra> {
    inner: Arc<SamplerInner<Extra>>,
}

impl<Extra: Serialize + Clone + Send + Sync + 'static> Sampler<Extra> {
    /// A sampler for `monitor` reporting through `reporter`, whose status starts with `stopped`.
    pub fn new(reporter: &Reporter, monitor: Arc<dyn Monitor>, stopped: Extra) -> Self {
        let (status, _) = watch::channel(SampledStatus {
            sampler: SamplerStatus::STOPPED,
            extra: stopped.clone(),
        });
        let state = SamplerState {
            own: SamplerStatus::STOPPED,
            extra: stopped,
            task: None,
        };
        let inner = Arc::new(SamplerInner {
            queue: reporter.queue(),
            monitor,
            status,
            state: Mutex::new(state),
        });
        let listener: Arc<dyn QueueListener> = inner.clone();
        inner.queue.listen(Arc::downgrade(&listener));
        Self { inner }
    }

    /// Its status, live.
    pub fn status(&self) -> watch::Receiver<SampledStatus<Extra>> {
        self.inner.status.subscribe()
    }

    /// Whether it is sampling.
    pub fn running(&self) -> bool {
        self.inner.state.lock().task.is_some()
    }

    /// Samples afresh from now on: what this interval sampled so far is dropped, what was queued is kept.
    pub fn start(&self, sample: Duration, report: Duration) {
        let inner = self.inner.clone();
        let task = tokio::spawn(async move {
            let mut interval = IntervalSamples::default();
            let mut started = Instant::now();
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + sample, sample);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticks.tick().await;
                if let Err(error) = inner.monitor.sample(&mut interval).await {
                    inner.set(|own| own.last_error = Some(describe(&error)));
                }
                if started.elapsed() + sample / 2 >= report {
                    started = Instant::now();
                    inner.report(std::mem::take(&mut interval));
                }
            }
        });
        let previous = {
            let mut state = self.inner.state.lock();
            state.task.replace(task)
        };
        if let Some(previous) = previous {
            previous.abort();
        }
        self.inner.set(|own| own.running = true);
    }

    /// Stops sampling, and drops what was not submitted.
    pub fn stop(&self) {
        let task = self.inner.state.lock().task.take();
        if let Some(task) = task {
            task.abort();
        }
        self.inner.queue.clear();
        self.inner.set(|own| own.running = false);
    }

    /// Changes what the monitor adds to the status.
    pub fn update(&self, change: impl FnOnce(&mut Extra)) {
        change(&mut self.inner.state.lock().extra);
        self.inner.set(|_| {});
    }

    /// Says why a sample failed, until the next batch is accepted.
    pub fn failed(&self, message: String) {
        self.inner.set(|own| own.last_error = Some(message));
    }
}

impl<Extra: Serialize + Clone + Send + Sync + 'static> SamplerInner<Extra> {
    /// Queues each series' summary of the interval, for the reporter's next look.
    fn report(&self, interval: IntervalSamples) {
        let observed_at = now_iso();
        for key in interval.series.keys() {
            let Some(target) = self.monitor.target(key) else {
                continue;
            };
            let metrics = interval.summaries(key, &target.dimensions);
            if !metrics.is_empty() {
                self.queue
                    .queue(observed_at.clone(), metrics, target.subject_id);
            }
        }
        self.set(|_| {});
    }

    /// Changes the sampler's own part of the status, with what is pending as it is now, and says so.
    fn set(&self, change: impl FnOnce(&mut SamplerStatus)) {
        let status = {
            let mut state = self.state.lock();
            change(&mut state.own);
            state.own.pending = self.queue.queued();
            SampledStatus {
                sampler: state.own.clone(),
                extra: state.extra.clone(),
            }
        };
        self.status.send_replace(status);
    }
}

impl<Extra: Serialize + Clone + Send + Sync + 'static> QueueListener for SamplerInner<Extra> {
    fn accepted(&self, submission: &Submission) {
        self.set(|own| {
            own.submitted += submission.accepted;
            own.last_submitted_at = Some(submission.submitted_at.clone());
            own.last_error = None;
        });
    }

    fn failed(&self, reason: &str) {
        self.set(|own| own.last_error = Some(reason.to_owned()));
    }
}

impl<Extra> Drop for Sampler<Extra> {
    fn drop(&mut self) {
        if let Some(task) = self.inner.state.lock().task.take() {
            task.abort();
        }
    }
}

/// The most entries kept for the next submission.
const MAX_PENDING: usize = 500;

#[derive(Default)]
struct JournalState {
    pending: Vec<(u64, PendingReport)>,
    /// Log lines already pending, by what they are, with their entry and how often they have been said since.
    repeated: HashMap<String, (u64, u64)>,
}

impl JournalState {
    fn add(&mut self, report: PendingReport, id: u64) -> u64 {
        self.pending.push((id, report));
        let excess = self.pending.len().saturating_sub(MAX_PENDING);
        self.pending.drain(..excess);
        id
    }
}

struct JournalInner {
    reporter: Weak<ReporterInner>,
    state: Mutex<JournalState>,
}

impl JournalInner {
    /// The next number the reporter gives a report.
    fn number(&self) -> u64 {
        self.reporter
            .upgrade()
            .map_or(0, |reporter| reporter.next.fetch_add(1, Ordering::Relaxed))
    }
}

impl ReportSource for JournalInner {
    /// What is pending. Lines said again from here on are new reports: these are on their way.
    fn held(&self) -> Vec<(u64, PendingReport)> {
        let mut state = self.state.lock();
        if !state.pending.is_empty() {
            state.repeated.clear();
        }
        state.pending.clone()
    }

    fn accepted(&self, sent: &HashSet<u64>, _submission: &Submission) {
        self.state
            .lock()
            .pending
            .retain(|(id, _)| !sent.contains(id));
    }

    // A failure is not logged: a failing studio API would otherwise fill the journal with itself.
    fn failed(&self, _reason: &str) {}
}

/// What the agent did and said, reported to the studio API: events, and its warnings and errors as logs.
///
/// Metrics say how much flowed; these say why it stopped, on the same timeline. Entries are kept and sent with the
/// reporter's next look, which sends at once whenever the journal has something; a batch that fails is retried with
/// the next, the oldest dropped beyond 500. The same log line said again before it is sent is counted on the first
/// (`context.repeated`) rather than sent again, so an error in a loop is one report that says how often.
#[derive(Clone)]
pub struct Journal {
    inner: Arc<JournalInner>,
}

impl Journal {
    /// A journal sent by `reporter`.
    pub fn new(reporter: &Reporter) -> Self {
        let inner = Arc::new(JournalInner {
            reporter: Arc::downgrade(&reporter.inner),
            state: Mutex::new(JournalState::default()),
        });
        reporter.add(inner.clone());
        Self { inner }
    }

    /// An event: `type` (`agent.started`, `process.crashed`, ...), flat `data`, about `subject_id` or the device.
    pub fn event(
        &self,
        kind: &str,
        data: serde_json::Map<String, Value>,
        subject_id: Option<String>,
    ) {
        let data: serde_json::Map<String, Value> = data
            .into_iter()
            .map(|(name, value)| (name, flat(value)))
            .collect();
        let payload = serde_json::json!({ "type": kind, "data": data });
        let id = self.inner.number();
        self.inner.state.lock().add(
            PendingReport {
                kind: "event",
                subject_id,
                observed_at: now_iso(),
                payload,
            },
            id,
        );
    }

    /// A warning or error the agent logged, as a log report about its device. `repeat` tells lines of one kind apart
    /// (the callsite): one said again before it is submitted is counted rather than sent again.
    pub fn log(
        &self,
        level: &str,
        repeat: &str,
        message: &str,
        mut context: serde_json::Map<String, Value>,
        at: String,
    ) {
        let key = format!("{level} {repeat}");
        let number = self.inner.number();
        let mut state = self.inner.state.lock();
        if let Some((id, count)) = state.repeated.get(&key).copied() {
            let count = count + 1;
            state.repeated.insert(key, (id, count));
            if let Some((_, report)) = state.pending.iter_mut().find(|(each, _)| *each == id)
                && let Some(context) = report
                    .payload
                    .get_mut("context")
                    .and_then(Value::as_object_mut)
            {
                context.insert("repeated".to_owned(), Value::from(count));
            }
            return;
        }
        for value in context.values_mut() {
            *value = flat(std::mem::take(value));
        }
        let message: String = message.chars().take(16_000).collect();
        let payload = serde_json::json!({ "level": level, "message": message, "context": context });
        let id = state.add(
            PendingReport {
                kind: "log",
                subject_id: None,
                observed_at: at,
                payload,
            },
            number,
        );
        state.repeated.insert(key, (id, 1));
    }
}

/// A value as an event's data or a log's context keeps it: as it is when flat, anything else as JSON.
fn flat(value: Value) -> Value {
    match value {
        Value::Array(_) | Value::Object(_) => {
            let text = value.to_string();
            Value::String(text.chars().take(2_000).collect())
        }
        flat => flat,
    }
}

/// The system's status as events, written to the journal as it changes (events.ts): `spec.applied` / `spec.failed`
/// when a key's runtime accepted a changed spec or failed applying one, `process.started` / `process.crashed` /
/// `process.stopped` for a key's process, and `runtime.error` when a key's runtime newly says why something failed.
/// What the agent does as it starts isn't news: each key's first accepted spec, and a process that was never running
/// being stopped. Runs until `status` closes.
pub fn journal_system(mut status: watch::Receiver<Value>, journal: Journal) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut previous = serde_json::Map::new();
        let mut accepted: HashMap<String, Value> = HashMap::new();
        loop {
            let current = match &*status.borrow_and_update() {
                Value::Object(current) => current.clone(),
                _ => serde_json::Map::new(),
            };
            for (key, now) in &current {
                for (kind, data) in system_events(key, now, previous.get(key), &mut accepted) {
                    journal.event(kind, data, None);
                }
            }
            previous = current;
            if status.changed().await.is_err() {
                return;
            }
        }
    })
}

fn system_events(
    key: &str,
    now: &Value,
    before: Option<&Value>,
    accepted: &mut HashMap<String, Value>,
) -> Vec<(&'static str, serde_json::Map<String, Value>)> {
    let field = |state: Option<&Value>, part: &str, name: &str| -> Value {
        state
            .and_then(|state| state.get(part))
            .and_then(|part| part.get(name))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let data = |pairs: Vec<(&str, Value)>| -> serde_json::Map<String, Value> {
        pairs
            .into_iter()
            .map(|(name, value)| (name.to_owned(), value))
            .collect()
    };
    let key_value = Value::String(key.to_owned());
    let mut events = Vec::new();

    // The spec, accepted or refused.
    let state = field(Some(now), "apply", "state");
    let revision = field(Some(now), "apply", "revision");
    let moved = before.is_none()
        || state != field(before, "apply", "state")
        || revision != field(before, "apply", "revision");
    if moved && state == "failed" {
        let error = field(Some(now), "apply", "error");
        let attempt = field(Some(now), "apply", "attempt");
        events.push((
            "spec.failed",
            data(vec![
                ("key", key_value.clone()),
                ("error", error),
                ("attempt", attempt),
            ]),
        ));
    } else if moved && state == "applied" {
        // The first spec a key accepts is the one the agent started with; only a different one after it is a change.
        let previous = accepted.insert(key.to_owned(), revision.clone());
        if previous.is_some_and(|previous| previous != revision) {
            events.push((
                "spec.applied",
                data(vec![("key", key_value.clone()), ("revision", revision)]),
            ));
        }
    }

    // The process, started, dead or stopped.
    let process = field(Some(now), "runtime", "state");
    let pid = field(Some(now), "runtime", "pid");
    let last_error = field(Some(now), "runtime", "lastError");
    let kind = match process.as_str() {
        Some("running") => Some("process.started"),
        Some("crashed") => Some("process.crashed"),
        Some("stopped") => Some("process.stopped"),
        _ => None,
    };
    let process_moved = match before {
        // A process that was never running is `stopped` from the start, which says nothing.
        None => process != "stopped",
        Some(_) => {
            process != field(before, "runtime", "state") || pid != field(before, "runtime", "pid")
        }
    };
    if let Some(kind) = kind
        && process_moved
    {
        let restarts = field(Some(now), "runtime", "restarts");
        let pairs = vec![
            ("key", key_value.clone()),
            ("pid", pid),
            ("restarts", restarts),
            ("error", last_error.clone()),
        ];
        events.push((kind, data(pairs)));
    }

    // The runtime newly saying why something failed; a crash says so itself.
    let said = field(before, "runtime", "lastError");
    if last_error.is_string() && last_error != said && process != "crashed" {
        events.push((
            "runtime.error",
            data(vec![("key", key_value), ("error", last_error)]),
        ));
    }
    events
}

/// One line the agent logged, as the agent API serves it.
#[derive(Debug, Clone, Serialize)]
pub struct LogLine {
    pub sequence: u64,
    /// Milliseconds since the epoch.
    pub timestamp: i64,
    /// `trace`, `debug`, `info`, `warning`, `error` or `fatal`, as logtape names them.
    pub level: String,
    /// The target, as dotted parts: `agent.cameras`.
    pub category: String,
    pub message: String,
}

/// How many lines are kept for a reader to catch up on.
const KEPT_LINES: usize = 1_000;

struct TailInner {
    run: String,
    kept: Mutex<(VecDeque<LogLine>, u64)>,
    added: broadcast::Sender<LogLine>,
}

/// The agent's latest log lines (the last 1000), for a peer to read and follow.
///
/// Every line the agent logs, at whatever level, kept in memory for as long as the agent is and never written
/// anywhere. Each line has a sequence number, one more than the line before, so a reader that follows again after its
/// stream ended asks for the lines after the last it heard, and hears none twice. The numbers start again with each
/// tail, so each has its own `run`: a reader names the run its sequence number is of, and one of another run is given
/// every line kept, to start over from.
#[derive(Clone)]
pub struct LogTail {
    inner: Arc<TailInner>,
}

impl LogTail {
    pub fn new() -> Self {
        let (added, _) = broadcast::channel(KEPT_LINES);
        Self {
            inner: Arc::new(TailInner {
                run: uuid::Uuid::new_v4().to_string(),
                kept: Mutex::new((VecDeque::with_capacity(KEPT_LINES), 0)),
                added,
            }),
        }
    }

    /// This tail's own ID: its sequence numbers mean nothing to a reader of another.
    pub fn run(&self) -> String {
        self.inner.run.clone()
    }

    /// The lines kept after `after` (`(run, sequence)`): all of them for another run's position, or none given.
    pub fn latest(&self, after: Option<(&str, u64)>) -> Vec<LogLine> {
        let kept = self.inner.kept.lock();
        Self::after(&self.inner.run, &kept.0, after)
    }

    fn after(run: &str, kept: &VecDeque<LogLine>, after: Option<(&str, u64)>) -> Vec<LogLine> {
        let sequence = after
            .filter(|(of, _)| *of == run)
            .map_or(0, |(_, sequence)| sequence);
        kept.iter()
            .filter(|line| line.sequence > sequence)
            .cloned()
            .collect()
    }

    /// Each line as it is logged.
    pub fn follow(&self) -> broadcast::Receiver<LogLine> {
        self.inner.added.subscribe()
    }

    /// The lines kept after `after`, as [`Self::latest`] gives them, and each new one from then on: taken together,
    /// so no line logged in between is missed or heard twice.
    pub fn follow_after(
        &self,
        after: Option<(&str, u64)>,
    ) -> (Vec<LogLine>, broadcast::Receiver<LogLine>) {
        let kept = self.inner.kept.lock();
        (
            Self::after(&self.inner.run, &kept.0, after),
            self.inner.added.subscribe(),
        )
    }

    /// Keeps a line, and tells the followers.
    pub fn push(&self, level: &str, category: &str, message: String) {
        let mut kept = self.inner.kept.lock();
        kept.1 += 1;
        let line = LogLine {
            sequence: kept.1,
            timestamp: chrono::Utc::now().timestamp_millis(),
            level: level.to_owned(),
            category: category.to_owned(),
            message,
        };
        if kept.0.len() >= KEPT_LINES {
            kept.0.pop_front();
        }
        kept.0.push_back(line.clone());
        let _ = self.inner.added.send(line);
    }
}

impl Default for LogTail {
    fn default() -> Self {
        Self::new()
    }
}

/// The `tracing` layer feeding `logs` every line, and `journal` (once it is set) the warnings and errors.
pub fn layer(
    logs: LogTail,
    journal: watch::Receiver<Option<Journal>>,
) -> impl tracing_subscriber::Layer<tracing_subscriber::Registry> + Send + Sync {
    AgentLayer { logs, journal }
}

struct AgentLayer {
    logs: LogTail,
    journal: watch::Receiver<Option<Journal>>,
}

/// A tracing level as logtape names it.
fn level_name(level: &tracing::Level) -> &'static str {
    match *level {
        tracing::Level::TRACE => "trace",
        tracing::Level::DEBUG => "debug",
        tracing::Level::INFO => "info",
        tracing::Level::WARN => "warning",
        tracing::Level::ERROR => "error",
    }
}

/// An event's message and its other fields.
#[derive(Default)]
struct Fields {
    message: String,
    values: serde_json::Map<String, Value>,
}

impl tracing::field::Visit for Fields {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.message = format!("{value:?}");
        } else {
            self.values
                .insert(field.name().to_owned(), Value::String(format!("{value:?}")));
        }
    }

    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        if field.name() == "message" {
            self.message = value.to_owned();
        } else {
            self.values
                .insert(field.name().to_owned(), Value::String(value.to_owned()));
        }
    }

    fn record_f64(&mut self, field: &tracing::field::Field, value: f64) {
        self.values
            .insert(field.name().to_owned(), Value::from(value));
    }

    fn record_i64(&mut self, field: &tracing::field::Field, value: i64) {
        self.values
            .insert(field.name().to_owned(), Value::from(value));
    }

    fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
        self.values
            .insert(field.name().to_owned(), Value::from(value));
    }

    fn record_bool(&mut self, field: &tracing::field::Field, value: bool) {
        self.values
            .insert(field.name().to_owned(), Value::from(value));
    }

    fn record_error(
        &mut self,
        field: &tracing::field::Field,
        value: &(dyn std::error::Error + 'static),
    ) {
        self.values
            .insert(field.name().to_owned(), Value::String(value.to_string()));
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for AgentLayer {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _context: tracing_subscriber::layer::Context<'_, S>,
    ) {
        let metadata = event.metadata();
        let mut fields = Fields::default();
        event.record(&mut fields);
        let level = level_name(metadata.level());
        let category = metadata.target().replace("::", ".");
        let mut line = fields.message.clone();
        for (name, value) in &fields.values {
            let value = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            line.push_str(&format!(" {name}={value}"));
        }
        self.logs.push(level, &category, line);
        if *metadata.level() > tracing::Level::WARN || category.contains("journal") {
            return;
        }
        let Some(journal) = self.journal.borrow().clone() else {
            return;
        };
        let mut context = fields.values;
        context.insert("logger".to_owned(), Value::String(category.clone()));
        let repeat = format!("{category} {}", metadata.name());
        journal.log(level, &repeat, &fields.message, context, now_iso());
    }
}
