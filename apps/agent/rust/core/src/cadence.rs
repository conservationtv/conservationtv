//! How often the agent reports what it measures. Its monitors summarise every [`REPORT_INTERVAL`], and the reporter
//! ([`crate::reporting::Reporter`]) sends every summary as it is while something about them is news, and one summary
//! of each series every [`QUIET_INTERVAL`] while nothing is. Most of the time nothing is: a healthy camera says the
//! same thing every fifteen seconds, and the studio API stores and judges it each time.
//!
//! What is news is decided here, by forming the opinion the studio API forms (`ctv-health`, the agent's port of
//! `@conservationtv/health`, by the same table of windows and thresholds), over the summaries the agent has made in
//! the window they judge: each subject the agent reports about is judged as the summaries arrive, from its last
//! opinion here, and an opinion that differs from its last, in its activity, its health or any check's health, is
//! news for [`NEWS_HOLDS`]. So is a subject's first. A recovery is news as soon as the API would take it, not once the
//! whole window has caught up. The studio API still forms the opinion that counts, from what it is sent: this only
//! chooses how much of it to send, so it need not agree with it. It judges every subject as asked for (`assumed`),
//! since the agent isn't told what the topology expects of each: something idle or switched off reads as unwell here,
//! steadily, and only a change is news.

use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use ctv_health::{
    ChannelContext, Context, DeviceContext, ExposureContext, ForwardContext, JudgedKind, Metric,
    Metrics, Opinion, OutputPart, ProgramContext, Reading, form_opinion, judged_kind_of,
};

use crate::reporting::{Dimensions, Summary, merge_summaries};

/// How often the monitors summarise, and the reporter looks at what they have.
pub const REPORT_INTERVAL: Duration = Duration::from_secs(15);

/// How often everything is sent while nothing is news: well inside the twelve minutes an opinion holds without a
/// report. What the agent reported holds meanwhile for as long as its organisation's controller hears it (the agent's
/// system/controller.rs), which ends it within a minute of the agent going; this only has to keep the charts fed.
pub const QUIET_INTERVAL: Duration = Duration::from_secs(180);

/// How long after a judgement changed every summary is sent as it is: the window the evaluators judge over.
const NEWS_HOLDS: Duration = Duration::from_secs(120);

/// How long a summary is kept to judge from, in milliseconds: the evaluators' window, and a report interval's slack.
const KEPT_MS: f64 = (NEWS_HOLDS.as_millis() + 2 * REPORT_INTERVAL.as_millis()) as f64;

/// The agent's own device, whose reports name no subject.
const OWN: &str = "";

/// One summary of a series made by a monitor, as the cadence is shown it.
#[derive(Debug, Clone)]
pub struct Observed {
    /// The subject it is about; None for the agent's own device.
    pub subject_id: Option<String>,
    /// When its interval ended, in milliseconds since the epoch.
    pub at: f64,
    pub name: String,
    pub unit: String,
    pub dimensions: Dimensions,
    pub summary: Summary,
}

/// What names a metric's series about its subject.
pub fn series_key(name: &str, unit: &str, dimensions: &Dimensions) -> String {
    let dimensions: Vec<String> = dimensions
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect();
    format!("{name} {unit} {}", dimensions.join(","))
}

/// A metric's series about a subject, and its summaries of late, oldest first.
struct Series {
    name: String,
    unit: String,
    dimensions: Dimensions,
    points: Vec<(f64, Summary)>,
}

/// Each subject's series, by their key.
type History = HashMap<String, BTreeMap<String, Series>>;

/// A subject's last opinion here, as the next is formed from, and as what would make it news.
struct Judgement {
    signature: String,
    /// None for a subject that couldn't be judged.
    opinion: Option<Opinion>,
}

/// An opinion as what would make it news: its activity, its health, and each check's health.
fn signature_of(opinion: &Opinion) -> String {
    let mut checks: Vec<String> = opinion
        .findings
        .iter()
        .map(|finding| format!("{}={}", finding.check, finding.health.as_str()))
        .collect();
    checks.sort();
    format!(
        "{} {} {}",
        opinion.activity.as_str(),
        opinion.health.as_str(),
        checks.join(" ")
    )
}

/// The evaluators' view of the summaries kept about a subject, as of `at`.
struct HistoryMetrics<'a> {
    history: &'a History,
    subject: String,
    at: f64,
}

impl Metrics for HistoryMetrics<'_> {
    /// Each series of the metric with points in the window, as one summary of them.
    fn over(&self, metric: Metric, seconds: f64) -> Vec<Reading> {
        let Some(about) = self.history.get(&self.subject) else {
            return Vec::new();
        };
        let from = self.at - seconds * 1000.0;
        about
            .iter()
            .filter(|(_, series)| series.name == metric.name && series.unit == metric.unit)
            .filter_map(|(key, series)| {
                let points: Vec<Summary> = series
                    .points
                    .iter()
                    .filter(|(at, _)| *at > from && *at <= self.at)
                    .map(|(_, summary)| *summary)
                    .collect();
                let summary = merge_summaries(&points)?;
                Some(Reading {
                    series_id: key.clone(),
                    dimensions: series.dimensions.clone(),
                    summary: ctv_health::Summary {
                        min: summary.min,
                        max: summary.max,
                        avg: summary.avg,
                        last: summary.last,
                    },
                })
            })
            .collect()
    }

    fn about(&self, subject_id: &str) -> Box<dyn Metrics + '_> {
        Box::new(HistoryMetrics {
            history: self.history,
            subject: subject_id.to_owned(),
            at: self.at,
        })
    }
}

/// Decides whether what the agent measures is news, from the summaries it is shown.
#[derive(Default)]
pub struct Cadence {
    history: History,
    /// Each subject's last judgement.
    judgements: HashMap<String, Judgement>,
    /// Until when something is news, in milliseconds since the epoch.
    news_until: f64,
}

impl Cadence {
    /// Whether something is news at `now`, so every summary should be sent as it is.
    pub fn news(&self, now: f64) -> bool {
        now < self.news_until
    }

    /// Takes in summaries just made, and judges the subjects they are about again, as of `now`. `own` is the agent's
    /// device as a subject, once known: reports about it are kept with those that name none.
    pub fn observe(&mut self, observed: Vec<Observed>, own: Option<&str>, now: f64) {
        let mut subjects = Vec::new();
        for metric in observed {
            let subject = match metric.subject_id.as_deref() {
                None => OWN.to_owned(),
                Some(subject) if Some(subject) == own => OWN.to_owned(),
                Some(subject) => subject.to_owned(),
            };
            if !subjects.contains(&subject) {
                subjects.push(subject.clone());
            }
            self.keep(subject, metric);
        }
        self.forget(now);
        for subject in subjects {
            let last = self.judgements.remove(&subject);
            let previous = last.as_ref().and_then(|last| last.opinion.as_ref());
            let judgement = self.judge(&subject, previous, now);
            if last.is_none_or(|last| last.signature != judgement.signature) {
                self.news_until = now + NEWS_HOLDS.as_millis() as f64;
            }
            self.judgements.insert(subject, judgement);
        }
    }

    fn keep(&mut self, subject: String, metric: Observed) {
        let key = series_key(&metric.name, &metric.unit, &metric.dimensions);
        let series = self
            .history
            .entry(subject)
            .or_default()
            .entry(key)
            .or_insert_with(|| Series {
                name: metric.name,
                unit: metric.unit,
                dimensions: metric.dimensions,
                points: Vec::new(),
            });
        series.points.push((metric.at, metric.summary));
    }

    /// Drops summaries too old to judge from; a series goes once it has none, and a subject, with its judgement,
    /// once it has no series.
    fn forget(&mut self, now: f64) {
        for about in self.history.values_mut() {
            for series in about.values_mut() {
                series.points.retain(|(at, _)| *at > now - KEPT_MS);
            }
            about.retain(|_, series| !series.points.is_empty());
        }
        self.history.retain(|_, about| !about.is_empty());
        let history = &self.history;
        self.judgements
            .retain(|subject, _| history.contains_key(subject));
    }

    /// The subject's opinion as of `now`, formed from its last as the API forms one. A subject of no kind judged by
    /// its own reports is its own signature, so it is news once.
    fn judge(&self, subject: &str, previous: Option<&Opinion>, now: f64) -> Judgement {
        let subject_id = if subject == OWN { "device:" } else { subject };
        let Some(kind) = judged_kind_of(subject_id) else {
            return Judgement {
                signature: "unjudged".to_owned(),
                opinion: None,
            };
        };
        let context = if subject == OWN {
            // The agent's own machine.
            Context::Device(DeviceContext {
                camera: false,
                camera_state: None,
            })
        } else {
            self.assumed(kind)
        };
        let metrics = HistoryMetrics {
            history: &self.history,
            subject: subject.to_owned(),
            at: now,
        };
        let opinion = form_opinion(&context, &metrics, previous, now);
        Judgement {
            signature: signature_of(&opinion),
            opinion: Some(opinion),
        }
    }

    /// What a subject of `kind` is taken to be meant to do: its job, asked for throughout. A forward and a preview
    /// send on their output's programme, which is the one programme the agent reports about, when it reports about
    /// one. No frame rate is expected of a programme, so OBS's is never too low: its skipped frames say when it
    /// struggles.
    fn assumed(&self, kind: JudgedKind) -> Context {
        let output_id = || {
            let mut programs = self
                .history
                .keys()
                .filter_map(|subject| subject.strip_prefix("program:"));
            match (programs.next(), programs.next()) {
                (Some(program), None) => program.to_owned(),
                _ => String::new(),
            }
        };
        match kind {
            JudgedKind::Device => Context::Device(DeviceContext {
                camera: true,
                camera_state: Some("enabled".to_owned()),
            }),
            JudgedKind::Exposure => Context::Exposure(ExposureContext {
                published: true,
                upstream_exposure_id: None,
                source_off: false,
                pushed: false,
            }),
            JudgedKind::Program => Context::Program(ProgramContext { fps: 0.0 }),
            JudgedKind::Forward => Context::Forward(ForwardContext {
                output_id: output_id(),
                enabled: true,
            }),
            JudgedKind::Preview => Context::Preview(OutputPart {
                output_id: output_id(),
            }),
            JudgedKind::Recorder => Context::Recorder,
            JudgedKind::Channel => Context::Channel(ChannelContext { forwarded: true }),
        }
    }
}
