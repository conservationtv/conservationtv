//! Reports to the studio API (`reports.submit`, signed as the device) and the agent's log tail: the TypeScript agent's
//! reporting/ (reporter.ts, sampler.ts, journal.ts, log-tail.ts, events.ts).
//!
//! - [`Reporter`]: one per agent; asks `whoami.get` who the device is once, and submits reports about it unless told
//!   another subject. Each monitor takes a [`MetricQueue`] of its own from it.
//! - [`Sampler`]: samples a monitor on a timer and submits each series' summary per interval.
//! - [`Journal`]: events and the agent's own warnings and errors, flushed every few seconds.
//! - [`LogTail`]: the latest log lines, followed over the agent API.
//! - [`layer`]: the `tracing` layer that feeds the journal and the log tail from the agent's logging.
//! - [`journal_system`]: the system's status changes as events in the journal.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use conservationtv_schema::reports::Metric;
use conservationtv_studio_sdk::versions::reports_submit_v1::{
    ReportSubmitV1Params, ReportSubmitV1ReportsItem,
};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;

use crate::converge::Cancel;

/// How often the agent reports what it measures (each monitor's summaries, the machine's samples).
pub const REPORT_INTERVAL: Duration = Duration::from_secs(15);

/// Metric dimensions, such as a load average's window.
pub type Dimensions = BTreeMap<String, String>;

/// What a reporter saw of a metric over an interval.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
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

/// One metric's value as the studio API takes it: a sample (`value`) or a summary of an interval's samples.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricPayload {
    pub name: String,
    pub unit: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<Summary>,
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

struct ReporterInner {
    studio: conservationtv_studio_sdk::Client,
    /// `device:<id>`, once asked.
    subject_id: Mutex<Option<String>>,
    /// The ask for the device under way, which every submission meanwhile waits on.
    asking: tokio::sync::Mutex<()>,
}

/// Submits the agent's reports to the studio API, as its device.
///
/// The agent knows only its key, so it asks the studio API who it is (`whoami.get`) before its first submission, and
/// again until it gets an answer. A submission that fails is kept by its queue and retried with the next. The API does
/// not deduplicate, so one that failed after being stored may be stored twice: these are cheap operational signals,
/// and losing a gap is worse.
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
            }),
        }
    }

    /// `device:<id>`, once the studio API has said which device the agent is.
    pub fn subject_id(&self) -> Option<String> {
        self.inner.subject_id.lock().clone()
    }

    /// A queue of a monitor's own.
    pub fn queue(&self) -> MetricQueue {
        MetricQueue {
            inner: Arc::new(QueueInner {
                reporter: self.clone(),
                pending: Mutex::new(Vec::new()),
                next: AtomicU64::new(0),
            }),
        }
    }

    /// Submits reports of any kind, those without a subject about the device; what the studio API accepted.
    pub async fn send(&self, pending: &[PendingReport]) -> anyhow::Result<Submission> {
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
        studio.handshake().await?;
        let device = studio.whoami().get().v1().await?;
        let subject = conservationtv_schema::reports::device_subject(&device.id);
        *self.inner.subject_id.lock() = Some(subject.clone());
        Ok(subject)
    }
}

struct QueueInner {
    reporter: Reporter,
    /// Each pending metric, numbered so a submission drops only what it sent.
    pending: Mutex<Vec<(u64, PendingReport)>>,
    next: AtomicU64,
}

/// One monitor's metrics, queued, and submitted through the agent's reporter in batches. A queue is submitted,
/// counted and dropped on its own schedule, so one monitor stopping never drops another's metrics.
#[derive(Clone)]
pub struct MetricQueue {
    inner: Arc<QueueInner>,
}

impl MetricQueue {
    /// Metrics queued but not yet accepted.
    pub fn queued(&self) -> usize {
        self.inner.pending.lock().len()
    }

    /// Queues `metrics`, observed at `observed_at` (ISO 8601) and about `subject_id`, or the device without one. Drops
    /// the oldest beyond what one submission carries (1000).
    pub fn queue(
        &self,
        observed_at: String,
        metrics: Vec<MetricPayload>,
        subject_id: Option<String>,
    ) {
        let mut pending = self.inner.pending.lock();
        for metric in metrics {
            let id = self.inner.next.fetch_add(1, Ordering::Relaxed);
            let payload = serde_json::to_value(&metric).unwrap_or(Value::Null);
            let report = PendingReport {
                kind: "metric",
                subject_id: subject_id.clone(),
                observed_at: observed_at.clone(),
                payload,
            };
            pending.push((id, report));
        }
        let excess = pending.len().saturating_sub(MAX_BATCH_REPORTS);
        pending.drain(..excess);
    }

    /// Submits every pending metric; on failure they are kept for the next time.
    pub async fn submit(&self) -> anyhow::Result<Submission> {
        let (ids, reports): (HashSet<u64>, Vec<PendingReport>) =
            self.inner.pending.lock().iter().cloned().unzip();
        let submission = self.inner.reporter.send(&reports).await?;
        // Keep only what was queued meanwhile; a clear meanwhile has dropped everything already.
        self.inner
            .pending
            .lock()
            .retain(|(id, _)| !ids.contains(id));
        Ok(submission)
    }

    /// Drops what was not submitted.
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
    /// Whether a submission is under way: a slow one must not hold up the samples, and the next report sends what
    /// it could not.
    reporting: bool,
}

struct SamplerInner<Extra> {
    queue: MetricQueue,
    monitor: Arc<dyn Monitor>,
    status: watch::Sender<SampledStatus<Extra>>,
    state: Mutex<SamplerState<Extra>>,
}

/// Samples a monitor every `sample`, and submits each series' summary every `report` (sampler.ts):
///
/// 1. every `sample`, it takes a sample into the interval's series. A sample still under way when the next is due
///    skips that one;
/// 2. the sample that ends an interval, within half a sample of `report` so timer jitter never stretches it by a whole
///    sample, starts the next interval and queues each series' summary, about the subject its key says;
/// 3. then submits the monitor's queue, unless a submission is under way.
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
            reporting: false,
        };
        Self {
            inner: Arc::new(SamplerInner {
                queue: reporter.queue(),
                monitor,
                status,
                state: Mutex::new(state),
            }),
        }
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

    /// Says why a sample failed, until the next submission.
    pub fn failed(&self, message: String) {
        self.inner.set(|own| own.last_error = Some(message));
    }
}

impl<Extra: Serialize + Clone + Send + Sync + 'static> SamplerInner<Extra> {
    /// Queues each series' summary of the interval and submits, unless a submission is under way. Not waited for.
    fn report(self: &Arc<Self>, interval: IntervalSamples) {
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
        {
            let mut state = self.state.lock();
            if state.reporting || self.queue.queued() == 0 {
                return;
            }
            state.reporting = true;
        }
        let inner = self.clone();
        tokio::spawn(async move {
            match inner.queue.submit().await {
                Ok(submission) => inner.set(|own| {
                    own.submitted += submission.accepted;
                    own.last_submitted_at = Some(submission.submitted_at);
                    own.last_error = None;
                }),
                Err(error) => inner.set(|own| own.last_error = Some(describe(&error))),
            }
            inner.state.lock().reporting = false;
        });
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

impl<Extra> Drop for Sampler<Extra> {
    fn drop(&mut self) {
        if let Some(task) = self.inner.state.lock().task.take() {
            task.abort();
        }
    }
}

/// How often what the journal holds is submitted.
const FLUSH_EVERY: Duration = Duration::from_secs(5);
/// The most entries kept for the next submission.
const MAX_PENDING: usize = 500;

#[derive(Default)]
struct JournalState {
    pending: Vec<(u64, PendingReport)>,
    next: u64,
    /// Log lines already pending, by what they are, with their entry and how often they have been said since.
    repeated: HashMap<String, (u64, u64)>,
    timer: Option<Cancel>,
}

impl JournalState {
    fn add(&mut self, report: PendingReport) -> u64 {
        let id = self.next;
        self.next += 1;
        self.pending.push((id, report));
        let excess = self.pending.len().saturating_sub(MAX_PENDING);
        self.pending.drain(..excess);
        id
    }
}

struct JournalInner {
    reporter: Reporter,
    state: Mutex<JournalState>,
    flushing: tokio::sync::Mutex<()>,
}

/// What the agent did and said, reported to the studio API: events, and its warnings and errors as logs.
///
/// Metrics say how much flowed; these say why it stopped, on the same timeline. Entries are kept and submitted every
/// few seconds; a submission that fails is retried with the next, the oldest dropped beyond 500. The same log line
/// said again before it is submitted is counted on the first (`context.repeated`) rather than sent again, so an error
/// in a loop is one report that says how often.
#[derive(Clone)]
pub struct Journal {
    inner: Arc<JournalInner>,
}

impl Journal {
    pub fn new(reporter: &Reporter) -> Self {
        Self {
            inner: Arc::new(JournalInner {
                reporter: reporter.clone(),
                state: Mutex::new(JournalState::default()),
                flushing: tokio::sync::Mutex::new(()),
            }),
        }
    }

    /// Starts flushing every few seconds.
    pub fn start(&self, cancel: Cancel) {
        let timer = {
            let mut state = self.inner.state.lock();
            if state.timer.is_some() {
                return;
            }
            let timer = cancel.child_token();
            state.timer = Some(timer.clone());
            timer
        };
        let journal = self.clone();
        tokio::spawn(async move {
            let mut ticks =
                tokio::time::interval_at(tokio::time::Instant::now() + FLUSH_EVERY, FLUSH_EVERY);
            loop {
                tokio::select! {
                    _ = ticks.tick() => journal.flush().await,
                    () = timer.cancelled() => return,
                }
            }
        });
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
        self.inner.state.lock().add(PendingReport {
            kind: "event",
            subject_id,
            observed_at: now_iso(),
            payload,
        });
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
        let id = state.add(PendingReport {
            kind: "log",
            subject_id: None,
            observed_at: at,
            payload,
        });
        state.repeated.insert(key, (id, 1));
    }

    /// Submits what is pending. A failure keeps it for the next time; it never fails.
    pub async fn flush(&self) {
        let _flushing = self.inner.flushing.lock().await;
        let (ids, reports): (HashSet<u64>, Vec<PendingReport>) = {
            let mut state = self.inner.state.lock();
            if state.pending.is_empty() {
                return;
            }
            // Lines said again from here on are new reports: these are on their way.
            state.repeated.clear();
            state.pending.iter().cloned().unzip()
        };
        // A failure is not logged: a failing studio API would otherwise fill the journal with itself.
        if self.inner.reporter.send(&reports).await.is_ok() {
            self.inner
                .state
                .lock()
                .pending
                .retain(|(id, _)| !ids.contains(id));
        }
    }

    /// Submits what is pending, then stops.
    pub async fn stop(&self) {
        let timer = self.inner.state.lock().timer.take();
        if let Some(timer) = timer {
            timer.cancel();
        }
        self.flush().await;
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
