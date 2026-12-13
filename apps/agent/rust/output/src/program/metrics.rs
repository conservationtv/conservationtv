//! The program's reports, from the output agent: every few seconds, a read of the program MediaMTX's metrics page (as
//! the gateway MediaMTX's is read) and the renderer's latest reading (crate::obs::renderer); every interval, each
//! subject's samples summarised (least, greatest, mean and last) and submitted (core's sampler):
//!
//! ```text
//!   program:<showId>       `show/program`: whether it is ready, what it receives, and whether it plays the offline
//!                          segment because the renderer isn't publishing to it; and the renderer's frame rate,
//!                          skipped frames, and its stream's congestion and reconnecting.
//!   forward:<forwardId>    what each forward destination of `show/program` is sent, and whether it is forwarding. The
//!                          destinations are told apart by their place in the path's `forward` list (`pos`), which the
//!                          program MediaMTX says the subject of (`destinations`, crate::program).
//!   preview:<previewId>    a preview pushed by URL is a forward destination too, reported as one. A preview published
//!                          by MoQ is its CLI's read of the preview's own path: what it reads, and whether it does.
//!   recorder:<recorderId>  whether the renderer records, and how big the recording is so far.
//! ```
//!
//! The programme's subject also has each layer of the show it draws, by a `layer` dimension (crate::show): the newest
//! revision the agent received of it, the newest its renderer drew, and whether the renderer has been behind.
//!
//! A read that fails samples nothing: a gap, not zeroes. Rates need two reads, so the first after a start has none.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use conservationtv_schema::reports::metrics::{forward, preview, program, recorder};
use ctv_agent_core::reporting::{
    Dimensions, IntervalSamples, Monitor, REPORT_INTERVAL, Reporter, SampledStatus, Sampler,
    SeriesTarget, add_rate,
};
use ctv_mediamtx::metrics_page::{
    ForwardReading, Read, forward_rates, publisher_rates, read_metrics_page,
};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::watch;

use super::{PROGRAM_PATH, ProgramDestination};
use crate::renderer::RendererReading;

/// How often the program MediaMTX and the renderer are read: a few times a report. The renderer checks OBS every 5
/// seconds too.
const SAMPLE_INTERVAL: Duration = Duration::from_secs(5);

/// What the program's reports are about: the program's subject, and the recorder's while there is one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramSubjects {
    pub program: String,
    pub recorder: Option<String>,
}

/// What the program metrics read: the program MediaMTX's metrics page, and what it publishes the program to.
pub trait ProgramSource: Send + Sync + 'static {
    fn metrics_url(&self) -> String;
    /// Each of `show/program`'s forward destinations, by its place in the list (`pos` - 1).
    fn destinations(&self) -> Vec<ProgramDestination>;
    /// Each preview published by MoQ's subject, by the path its CLI reads.
    fn moq_previews(&self) -> BTreeMap<String, String>;
}

/// What reading the program adds to its sampler's status.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramReads {
    /// ISO 8601.
    pub last_scraped_at: Option<String>,
}

pub type ProgramMetricsStatus = SampledStatus<ProgramReads>;

/// The renderer's latest reading, or `None` while it isn't reached.
pub type RendererReader = Arc<dyn Fn() -> Option<RendererReading> + Send + Sync>;

/// One layer of the show, as the `show` key last saw it: what the agent received of it and what the renderer drew.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LayerReading {
    /// The layer's ID: the show's own for its base.
    pub layer: String,
    /// The newest revision the agent received from the show's object.
    pub received: Option<i64>,
    /// The newest revision the renderer drew.
    pub settled: Option<i64>,
    /// Whether the renderer has drawn an older revision than received for longer than a change takes to draw.
    pub behind: bool,
}

/// Each layer of the show the programme draws, as the `show` key writes it: none while it draws none.
pub type ShowLayerReadings = Arc<Mutex<Vec<LayerReading>>>;

/// What separates a layer's series key from the programme's subject: never in a subject ID.
const LAYER_KEY: &str = "#layer=";

#[derive(Default)]
struct Reads {
    subjects: Option<ProgramSubjects>,
    /// The last reads, for the rates the next ones move at.
    previous: Option<Read>,
    previous_renderer: Option<RendererReading>,
}

struct ProgramMonitor {
    source: Arc<dyn ProgramSource>,
    renderer: RendererReader,
    layers: ShowLayerReadings,
    http: reqwest::Client,
    reads: Mutex<Reads>,
    /// The sampler, set once made, for the status the monitor adds to.
    sampler: OnceLock<std::sync::Weak<Sampler<ProgramReads>>>,
}

/// Reads the program and the renderer every few seconds, and submits each subject's summary to the studio API per
/// interval.
pub struct ProgramMetrics {
    monitor: Arc<ProgramMonitor>,
    sampler: Arc<Sampler<ProgramReads>>,
}

impl ProgramMetrics {
    pub fn new(
        reporter: &Reporter,
        source: Arc<dyn ProgramSource>,
        renderer: RendererReader,
        layers: ShowLayerReadings,
    ) -> Self {
        let monitor = Arc::new(ProgramMonitor {
            source,
            renderer,
            layers,
            http: reqwest::Client::new(),
            reads: Mutex::new(Reads::default()),
            sampler: OnceLock::new(),
        });
        let sampler = Arc::new(Sampler::new(
            reporter,
            monitor.clone(),
            ProgramReads::default(),
        ));
        let _ = monitor.sampler.set(Arc::downgrade(&sampler));
        Self { monitor, sampler }
    }

    pub fn status(&self) -> watch::Receiver<ProgramMetricsStatus> {
        self.sampler.status()
    }

    /// Report about `subjects` from now on, starting the timer if it isn't running.
    pub fn apply(&self, subjects: ProgramSubjects) {
        self.monitor.reads.lock().subjects = Some(subjects);
        if self.sampler.running() {
            return;
        }
        self.sampler.start(SAMPLE_INTERVAL, REPORT_INTERVAL);
    }

    /// Stop reading, and drop what was not submitted.
    pub fn stop(&self) {
        *self.monitor.reads.lock() = Reads::default();
        self.sampler.stop();
    }
}

impl Monitor for ProgramMonitor {
    /// Sample the renderer's latest reading, then the program MediaMTX's metrics page, into each subject's interval.
    /// A read of the page that fails is an error, for the status, having sampled the renderer's.
    fn sample<'a>(&'a self, samples: &'a mut IntervalSamples) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let Some(subjects) = self.reads.lock().subjects.clone() else {
                return Ok(());
            };
            self.sample_renderer(samples, &subjects);
            self.sample_layers(samples, &subjects.program);
            // A MoQ preview's path is read by its CLI alone, which publishes it.
            let previews = self.source.moq_previews();
            let known = previews.clone();
            let paths = move |path: &str| known.contains_key(path).then(|| path.to_owned());
            let url = self.source.metrics_url();
            let page = read_metrics_page(&self.http, &url, &paths).await?;
            let read = page.read;
            let previous = self.reads.lock().previous.take();
            // Rates move between this read and the previous one, so there are none on the first.
            let since = previous.as_ref().and_then(|previous| {
                let seconds = (read.at - previous.at) / 1000.0;
                (seconds > 0.0).then_some((previous, seconds))
            });
            sample_program(samples, &subjects.program, &read, since);
            self.sample_destinations(samples, &read, since);
            sample_moq_previews(samples, &previews, &read, since);
            let at = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(read.at as i64)
                .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            self.reads.lock().previous = Some(read);
            if let Some(sampler) = self.sampler.get().and_then(std::sync::Weak::upgrade) {
                sampler.update(|reads| reads.last_scraped_at = at);
            }
            Ok(())
        })
    }

    /// A layer's series is the programme's subject with the layer as a dimension; any other key is its subject.
    fn target(&self, key: &str) -> Option<SeriesTarget> {
        let Some((subject, layer)) = key.split_once(LAYER_KEY) else {
            return Some(SeriesTarget {
                subject_id: Some(key.to_owned()),
                dimensions: Dimensions::new(),
            });
        };
        Some(SeriesTarget {
            subject_id: Some(subject.to_owned()),
            dimensions: Dimensions::from([("layer".to_owned(), layer.to_owned())]),
        })
    }
}

impl ProgramMonitor {
    /// Each layer of the show the programme draws, about the programme by its `layer`: the revisions received and
    /// drawn, as far as there are any, and whether it is behind.
    fn sample_layers(&self, samples: &mut IntervalSamples, subject: &str) {
        for reading in self.layers.lock().iter() {
            let key = format!("{subject}{LAYER_KEY}{}", reading.layer);
            if let Some(received) = reading.received {
                samples.add(&key, program::LAYER_RECEIVED, received as f64);
            }
            if let Some(settled) = reading.settled {
                samples.add(&key, program::LAYER_SETTLED, settled as f64);
            }
            samples.add(
                &key,
                program::LAYER_BEHIND,
                if reading.behind { 1.0 } else { 0.0 },
            );
        }
    }

    /// Each forward destination of `show/program`, about the subject its place in the list says: connected while it
    /// is forwarding, and what it was sent since the previous read, nothing while it has no destination in the read.
    fn sample_destinations(
        &self,
        samples: &mut IntervalSamples,
        read: &Read,
        since: Option<(&Read, f64)>,
    ) {
        let rates = since.map(|(previous, seconds)| forward_rates(read, previous, seconds));
        for (index, destination) in self.source.destinations().iter().enumerate() {
            let found = forward_at(read, index as u32 + 1);
            let (subject, connected, egress) = match destination {
                ProgramDestination::Forward(subject) => {
                    (subject, forward::CONNECTED, forward::EGRESS_BITRATE)
                }
                ProgramDestination::Preview(subject) => {
                    (subject, preview::CONNECTED, preview::EGRESS_BITRATE)
                }
            };
            let forwarding = found.is_some_and(|(_, reading)| reading.state == "forwarding");
            samples.add(subject, connected, if forwarding { 1.0 } else { 0.0 });
            let Some(rates) = &rates else { continue };
            // One missing from the read was sent nothing; one whose count went back gives no rate.
            let rate = match found {
                None => Some(0.0),
                Some((id, _)) => rates.get(id).copied(),
            };
            if let Some(rate) = rate {
                samples.add(subject, egress, rate);
            }
        }
    }

    /// The renderer's latest reading, once: its frame rate, skipped frames, its stream's state, and its recording's.
    fn sample_renderer(&self, samples: &mut IntervalSamples, subjects: &ProgramSubjects) {
        let Some(reading) = (self.renderer)() else {
            return;
        };
        let previous = {
            let mut reads = self.reads.lock();
            if reads
                .previous_renderer
                .is_some_and(|previous| previous.at == reading.at)
            {
                return;
            }
            reads.previous_renderer.replace(reading)
        };
        let subject = &subjects.program;
        samples.add(subject, program::FPS, reading.fps);
        samples.add(subject, program::CONGESTION, reading.congestion);
        samples.add(
            subject,
            program::RECONNECTING,
            if reading.reconnecting { 1.0 } else { 0.0 },
        );
        if let Some(previous) = previous {
            sample_skipped(samples, subject, &reading, &previous);
        }
        let (Some(recorder_subject), Some(record)) = (&subjects.recorder, reading.record) else {
            return;
        };
        samples.add(
            recorder_subject,
            recorder::ACTIVE,
            if record.active { 1.0 } else { 0.0 },
        );
        samples.add(recorder_subject, recorder::BYTES, record.bytes);
    }
}

/// The forward destination of `show/program` at `pos` (from 1) in a read, if it has one, and its ID there.
fn forward_at(read: &Read, pos: u32) -> Option<(&String, &ForwardReading)> {
    // MediaMTX gives a destination a new ID whenever it starts afresh: its place in the list is what stays.
    read.forwards
        .iter()
        .find(|(_, reading)| reading.path == PROGRAM_PATH && reading.pos == pos)
}

/// `show/program`: ready, what it receives, and whether the renderer publishes to it or the offline segment plays.
fn sample_program(
    samples: &mut IntervalSamples,
    subject: &str,
    read: &Read,
    since: Option<(&Read, f64)>,
) {
    let reading = read.paths.get(PROGRAM_PATH);
    let ready = reading.map_or(0.0, |reading| reading.ready);
    samples.add(subject, program::READY, if ready > 0.0 { 1.0 } else { 0.0 });
    samples.add(
        subject,
        program::FALLBACK,
        if read.rtmp_published.contains(PROGRAM_PATH) {
            0.0
        } else {
            1.0
        },
    );
    let Some((previous, seconds)) = since else {
        return;
    };
    let (Some(reading), Some(before)) = (reading, previous.paths.get(PROGRAM_PATH)) else {
        return;
    };
    let mut rates = Vec::new();
    add_rate(
        &mut rates,
        reading.inbound_bytes,
        before.inbound_bytes,
        seconds,
        8.0,
    );
    for rate in rates {
        samples.add(subject, program::INGEST_BITRATE, rate);
    }
}

/// Each preview published by MoQ: its CLI's read of the preview's path.
fn sample_moq_previews(
    samples: &mut IntervalSamples,
    previews: &BTreeMap<String, String>,
    read: &Read,
    since: Option<(&Read, f64)>,
) {
    let rates = since.map(|(previous, seconds)| publisher_rates(read, previous, seconds));
    let reading: BTreeSet<&str> = read
        .publishers
        .values()
        .map(|publisher| publisher.path.as_str())
        .collect();
    for (path, subject) in previews {
        samples.add(
            subject,
            preview::CONNECTED,
            if reading.contains(path.as_str()) {
                1.0
            } else {
                0.0
            },
        );
        if let Some(rates) = &rates {
            samples.add(
                subject,
                preview::EGRESS_BITRATE,
                rates.get(path).copied().unwrap_or(0.0),
            );
        }
    }
}

/// How many frames a second the renderer skipped rendering and encoding between two readings.
fn sample_skipped(
    samples: &mut IntervalSamples,
    subject: &str,
    reading: &RendererReading,
    previous: &RendererReading,
) {
    let seconds = (reading.at - previous.at) as f64 / 1000.0;
    if seconds <= 0.0 {
        return;
    }
    let mut render = Vec::new();
    add_rate(
        &mut render,
        reading.render_skipped_frames,
        previous.render_skipped_frames,
        seconds,
        1.0,
    );
    for rate in render {
        samples.add(subject, program::RENDER_SKIPPED, rate);
    }
    let mut output = Vec::new();
    add_rate(
        &mut output,
        reading.output_skipped_frames,
        previous.output_skipped_frames,
        seconds,
        1.0,
    );
    for rate in output {
        samples.add(subject, program::OUTPUT_SKIPPED, rate);
    }
}
