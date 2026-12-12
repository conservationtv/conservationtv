//! The uplink an exposure is published over, as its publisher measures it. A publisher that reports on itself (the moq
//! CLI's `import --report`, a browser's `stats: true`) names a `stats.json` track in its catalog's `stats` section,
//! written about once a second while someone reads it: per rendition what it sent and skipped, and its connection's
//! round trip, send-rate estimate, loss and sent bytes. The agent reads it back through the relay on the session that
//! already follows the catalog ([`crate::relay_check`]), grades each report against the one before (hang's
//! `health::publisher`), and reports what it found about the exposure (`uplink.*`).
//!
//! A report sits below every media track, so a publisher whose link falls below its media rate sends none at all: while
//! the catalog names a report, each sample says whether one arrived since the last (`uplink.reported`), and silence is
//! itself the signal. A browser's report carries no loss or sent bytes, so it is graded on its round trip alone.

use std::time::Duration;

use conservationtv_schema::reports::metrics::uplink as metric;
use ctv_agent_core::reporting::IntervalSamples;
use ctv_agent_moq::hang::health::{
    self, Evidence, Health, Input, Observer, Report, Sample, Thresholds,
};
use ctv_agent_moq::hang::stats::Snapshot;
use ctv_agent_moq::moq_net::{Path, broadcast};
use ctv_agent_moq::{Read, each_snapshot};
use parking_lot::Mutex;
use std::sync::Arc;

/// What one graded report says of the uplink, each only when the reports could show it.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct UplinkReading {
    /// Round trip, in milliseconds.
    pub rtt: Option<f64>,
    /// Bytes lost per byte sent since the report before.
    pub loss: Option<f64>,
    /// The send-rate estimate over the bitrate sent since the report before.
    pub headroom: Option<f64>,
    /// Of the renditions, the largest share of frames skipped before sending since the report before.
    pub skipped: Option<f64>,
}

/// The value `evidence` gives `input`, where it could be shown.
fn value_of(evidence: &[Evidence], input: Input) -> Option<f64> {
    evidence
        .iter()
        .find(|each| each.input == input)
        .and_then(|each| each.value)
}

/// What `health`, a graded publisher report, says of the uplink: of its renditions, the one skipping most.
pub fn reading_of(health: &Health) -> UplinkReading {
    let transport = &health.transport.evidence;
    let skipped = health
        .renditions
        .values()
        .filter_map(|rendition| value_of(&rendition.evidence, Input::Skipped))
        .reduce(f64::max);
    UplinkReading {
        rtt: value_of(transport, Input::Rtt),
        loss: value_of(transport, Input::Loss),
        headroom: value_of(transport, Input::Headroom),
        skipped,
    }
}

/// Grades `snapshot`, read from the broadcast at `path`, against the report before it, if any. Read as it arrives:
/// the interval between two reports is their uptimes', not their arrival times'.
pub fn grade(
    path: &Path,
    snapshot: Snapshot,
    previous: Option<&Report<Snapshot>>,
) -> (Health, Report<Snapshot>) {
    let report = Report::new(Observer::new(path.clone(), None), snapshot);
    let sample = Sample::new(&report, Duration::ZERO);
    let sample = match previous {
        Some(previous) => sample.with_uptime(previous),
        None => sample,
    };
    let health = health::publisher(&sample, &Thresholds::default());
    (health, report)
}

/// One broadcast's reports since the last sample, and whether its catalog names a report at all.
#[derive(Debug, Default)]
pub struct UplinkSamples {
    /// Whether the catalog names a report now: only then is its silence a finding.
    pub named: bool,
    reports: u64,
    readings: Vec<UplinkReading>,
}

impl UplinkSamples {
    /// A report arrived and was graded.
    pub fn record(&mut self, health: &Health) {
        self.reports += 1;
        self.readings.push(reading_of(health));
    }

    /// Add what came in since the last sample to `key`'s series in `samples`, and start over.
    pub fn sample_into(&mut self, samples: &mut IntervalSamples, key: &str) {
        if self.named {
            samples.add(
                key,
                metric::REPORTED,
                if self.reports > 0 { 1.0 } else { 0.0 },
            );
        }
        for reading in &self.readings {
            for (value, metric) in [
                (reading.rtt, metric::RTT),
                (reading.loss, metric::LOSS),
                (reading.headroom, metric::HEADROOM),
                (reading.skipped, metric::SKIPPED),
            ] {
                if let Some(value) = value {
                    samples.add(key, metric, value);
                }
            }
        }
        self.clear();
    }

    /// Forget what came in since the last sample, as when the broadcast it was of has gone.
    pub fn clear(&mut self) {
        self.reports = 0;
        self.readings.clear();
    }
}

/// Follows the report the catalog names, `track` on `broadcast` (at `path`), until dropped, grading each against the
/// one before into `into`. A subscription that fails or ends is made again after a second, its first report graded
/// afresh.
pub async fn follow_report(
    broadcast: broadcast::Consumer,
    path: Path,
    track: String,
    into: Arc<Mutex<UplinkSamples>>,
) {
    let mut previous: Option<Report<Snapshot>> = None;
    each_snapshot::<Snapshot>(&broadcast, &track, Read::Each, |snapshot, first| {
        if first {
            previous = None;
        }
        let (health, report) = grade(&path, snapshot, previous.as_ref());
        into.lock().record(&health);
        previous = Some(report);
    })
    .await;
}
