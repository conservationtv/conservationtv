//! Whether a relay that answers with a stats page has each exposure the agent covers there, and what it receives of
//! it. A hosted relay an encoder publishes to itself (an IRLrelays relay) has no agent of its own and publishes no stats
//! by MoQ: it answers a private URL as an SRT Live Server's stats page (NOALBS's `SrtLiveServer` stream server,
//! whichever protocol it is published by), `publishers` by publisher while something publishes, each with the
//! `bitrate` it receives in kilobits a second, and none while nothing does. One relay carries one stream, so whatever
//! publishes there is the exposure.
//!
//! Each page is asked every few seconds, and the exposure reported about as any on a relay is: whether the relay has it
//! (`relay.announced`), what it receives (`relay.ingest.bitrate`), and an event when it comes or goes
//! (`broadcast.announced`, `broadcast.withdrawn`). A page that cannot be read, or answers something else, adds nothing
//! for that sample: a gap, not a relay without the exposure.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use conservationtv_schema::reports::metrics::relay as metric;
use conservationtv_schema::reports::{SubjectKind, subject};
use ctv_agent_core::reporting::{
    Dimensions, IntervalSamples, Journal, Monitor, REPORT_INTERVAL, Reporter, Sampler, SeriesTarget,
};
use ctv_agent_gateway::spec::PolledPage;
use futures_util::future::{BoxFuture, join_all};
use parking_lot::Mutex;
use serde::Deserialize;

/// How often each page is asked; each exposure's summary is submitted every `REPORT_INTERVAL`.
const SAMPLE: Duration = Duration::from_secs(5);

/// How long a page has to answer, before that sample is left out: under a sample, so a slow one skips none.
const TIMEOUT: Duration = Duration::from_secs(4);

/// One publisher on an SRT Live Server's stats page, as far as it is read: kilobits a second, when it says.
#[derive(Deserialize)]
struct Publisher {
    bitrate: Option<f64>,
}

/// An SRT Live Server's stats page, as far as it is read: who publishes now, by publisher.
#[derive(Deserialize)]
struct Stats {
    publishers: Option<BTreeMap<String, Publisher>>,
}

/// What a page said: whether anything publishes to the relay, and the bits a second it receives.
struct PageReading {
    publishing: bool,
    bitrate: f64,
}

/// Ask a page once. Fails if it does not answer in time, answers an error, or answers something else. The failure
/// never quotes the URL, which is a secret.
async fn read_page(http: &reqwest::Client, url: &str) -> Result<PageReading, String> {
    let response = http
        .get(url)
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|error| error.without_url().to_string())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "The relay answered HTTP {} for its stats",
            status.as_u16()
        ));
    }
    let stats: Stats = response
        .json()
        .await
        .map_err(|error| error.without_url().to_string())?;
    let publishers = stats.publishers.unwrap_or_default();
    let kilobits: f64 = publishers
        .values()
        .map(|publisher| publisher.bitrate.unwrap_or(0.0))
        .sum();
    Ok(PageReading {
        publishing: !publishers.is_empty(),
        bitrate: kilobits * 1000.0,
    })
}

#[derive(Default)]
struct PagesState {
    /// Each page polled, by its exposure.
    pages: BTreeMap<String, PolledPage>,
    /// The exposures the relays had at the last sample: what a change is told from.
    had: BTreeSet<String>,
    /// The exposures whose page could not be read at the last sample: said once, not every sample.
    unread: BTreeSet<String>,
}

struct PagesMonitor {
    http: reqwest::Client,
    journal: Journal,
    state: Mutex<PagesState>,
}

impl PagesMonitor {
    /// Sample what a page said of its exposure, and say when the relay came to have it, or lost it.
    fn read(&self, samples: &mut IntervalSamples, exposure_id: &str, reading: &PageReading) {
        let mut state = self.state.lock();
        if state.unread.remove(exposure_id) {
            tracing::info!(
                exposure_id,
                "The stats page for {exposure_id} answers again"
            );
        }
        samples.add(
            exposure_id,
            metric::ANNOUNCED,
            if reading.publishing { 1.0 } else { 0.0 },
        );
        samples.add(exposure_id, metric::INGEST_BITRATE, reading.bitrate);
        if reading.publishing == state.had.contains(exposure_id) {
            return;
        }
        if reading.publishing {
            state.had.insert(exposure_id.to_owned());
        } else {
            state.had.remove(exposure_id);
        }
        drop(state);
        let kind = if reading.publishing {
            "broadcast.announced"
        } else {
            "broadcast.withdrawn"
        };
        self.journal.event(
            kind,
            serde_json::Map::new(),
            Some(subject(SubjectKind::Exposure, exposure_id)),
        );
    }

    /// Say that a page could not be read, the first time it cannot.
    fn failed(&self, exposure_id: &str, reason: &str) {
        if !self.state.lock().unread.insert(exposure_id.to_owned()) {
            return;
        }
        tracing::error!(
            exposure_id,
            "The stats page for {exposure_id} could not be read: {reason}"
        );
    }
}

impl Monitor for PagesMonitor {
    /// Ask every page at once, and sample what each said.
    fn sample<'a>(&'a self, samples: &'a mut IntervalSamples) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let pages: Vec<PolledPage> = self.state.lock().pages.values().cloned().collect();
            let readings =
                join_all(pages.iter().map(|page| read_page(&self.http, &page.url))).await;
            for (page, reading) in pages.iter().zip(readings) {
                // One removed while its page was asked is no longer reported about.
                if !self.state.lock().pages.contains_key(&page.exposure_id) {
                    continue;
                }
                match reading {
                    Ok(reading) => self.read(samples, &page.exposure_id, &reading),
                    Err(reason) => self.failed(&page.exposure_id, &reason),
                }
            }
            Ok(())
        })
    }

    fn target(&self, key: &str) -> Option<SeriesTarget> {
        Some(SeriesTarget {
            subject_id: Some(subject(SubjectKind::Exposure, key)),
            dimensions: Dimensions::new(),
        })
    }
}

/// Whether each relay with a stats page has the exposure the agent covers there, each polled while it is given,
/// reported while there are any.
pub struct RelayPages {
    monitor: Arc<PagesMonitor>,
    sampler: Sampler<()>,
}

impl RelayPages {
    pub fn new(reporter: &Reporter, journal: Journal) -> Self {
        let monitor = Arc::new(PagesMonitor {
            http: reqwest::Client::new(),
            journal,
            state: Mutex::default(),
        });
        let sampler = Sampler::new(reporter, monitor.clone(), ());
        Self { monitor, sampler }
    }

    /// How many pages are polled.
    pub fn size(&self) -> usize {
        self.monitor.state.lock().pages.len()
    }

    /// Polls each page, and no other.
    pub fn set(&self, pages: &[PolledPage]) {
        let polling = {
            let mut state = self.monitor.state.lock();
            state.pages = pages
                .iter()
                .map(|page| (page.exposure_id.clone(), page.clone()))
                .collect();
            let PagesState { pages, had, unread } = &mut *state;
            had.retain(|exposure_id| pages.contains_key(exposure_id));
            unread.retain(|exposure_id| pages.contains_key(exposure_id));
            !pages.is_empty()
        };
        if polling && !self.sampler.running() {
            self.sampler.start(SAMPLE, REPORT_INTERVAL);
        }
        if !polling && self.sampler.running() {
            self.sampler.stop();
        }
    }

    pub fn close(&self) {
        self.set(&[]);
    }
}
