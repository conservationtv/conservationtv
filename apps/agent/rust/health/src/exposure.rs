//! A delivery's opinion (exposure.ts): each hop that reported (the paths MediaMTX serves, the relay, the uplink),
//! judged only where something asked for it. With none reporting there is nothing to judge by, and with none asked
//! for the exposure is idle.

use std::collections::BTreeMap;

use conservationtv_schema::health::{self as rules, Band};
use conservationtv_schema::reports::metrics::{path, relay};

use crate::checks::{check, health_above, health_below};
use crate::{Activity, Finding, Input, Reading, Verdict};

use rules::exposure::{
    ANNOUNCED, FRAME_ERRORS, INGEST, MIN_DEMAND, PUBLISHER, READY, READY_DEGRADED_ON_DEMAND, STALE,
    WATCHED_BITRATE, uplink,
};

/// What the topology expects of an exposure.
#[derive(Debug, Clone, PartialEq)]
pub struct ExposureContext {
    /// Whether an exposure downstream is published from it: its path is read by a publisher for as long as it runs.
    pub published: bool,
    /// The exposure it is published from, if it is.
    pub upstream_exposure_id: Option<String>,
    /// Whether its stream's camera is switched off.
    pub source_off: bool,
    /// Whether its stream is pushed: it has no source device, so it is there only while someone publishes it.
    pub pushed: bool,
}

/// One hop's findings, and whether anything asked for it.
struct Part {
    demanded: bool,
    findings: Vec<Finding>,
}

pub(crate) fn evaluate(context: &ExposureContext, input: &Input) -> Verdict {
    if context.source_off {
        return Verdict::inactive(Activity::Off, "source");
    }
    let window = input.window_of(rules::WINDOW);
    let parts: Vec<Part> = [
        path_part(context, input, window),
        relay_part(context, input, window),
        uplink_part(input, window),
    ]
    .into_iter()
    .flatten()
    .collect();
    if parts.is_empty() {
        return Verdict::of(vec![Finding::unknown("reports")]);
    }
    let demanded: Vec<Finding> = parts
        .into_iter()
        .filter(|part| part.demanded)
        .flat_map(|part| part.findings)
        .collect();
    // A part asked for always has findings: none asked for is idle.
    if demanded.is_empty() {
        return Verdict::inactive(Activity::Idle, "demand");
    }
    Verdict::of(demanded)
}

/// A share, clamped to what a share can be.
fn share(value: f64) -> f64 {
    value.clamp(0.0, 1.0)
}

/// Each check's worst finding, of several series'; the first of equals.
fn worst_of_each(findings: Vec<Finding>) -> Vec<Finding> {
    let mut worst: Vec<Finding> = Vec::new();
    for finding in findings {
        match worst.iter_mut().find(|each| each.check == finding.check) {
            Some(each) if finding.health.is_worse(each.health) => *each = finding,
            Some(_) => {}
            None => worst.push(finding),
        }
    }
    worst
}

/// Whether the relay sent an exposure on to viewers over the window, by its egress readings.
fn is_watched(egress: &[Reading]) -> bool {
    egress
        .iter()
        .any(|reading| reading.summary.avg >= WATCHED_BITRATE)
}

/// Each series' reading of a metric, by the rendition an agent from before an exposure was one path names it by, or
/// none: the exposure's path.
fn by_series(readings: Vec<Reading>) -> BTreeMap<String, Reading> {
    readings
        .into_iter()
        .map(|reading| {
            let series = reading
                .dimensions
                .get("rendition")
                .cloned()
                .unwrap_or_default();
            (series, reading)
        })
        .collect()
}

/// What the reporter said of the exposure's paths over the window, each metric by series.
struct PathReadings {
    ready: BTreeMap<String, Reading>,
    read: BTreeMap<String, Reading>,
    readers: BTreeMap<String, Reading>,
    ingest: BTreeMap<String, Reading>,
    errors: BTreeMap<String, Reading>,
    publisher: BTreeMap<String, Reading>,
}

/// The share of the window a path was asked for: a pushed one's while it was published to; all of it when a
/// publisher is planned to read it; otherwise for as long as it was read, or had readers, or all of it when the
/// agent says neither.
fn demand_for(series: &str, readings: &PathReadings, context: &ExposureContext) -> f64 {
    if context.pushed {
        return share(
            readings
                .ready
                .get(series)
                .map_or(0.0, |ready| ready.summary.avg),
        );
    }
    if context.published {
        return 1.0;
    }
    let asked = readings
        .read
        .get(series)
        .or_else(|| readings.readers.get(series));
    asked.map_or(1.0, |asked| share(asked.summary.avg))
}

/// The paths' findings: each check's worst, of the series asked for. None when no path reported being ready or not.
fn path_part(context: &ExposureContext, input: &Input, window: f64) -> Option<Part> {
    let over = |metric| by_series(input.metrics.over(metric, window));
    let readings = PathReadings {
        ready: over(READY.metric),
        read: over(path::READ),
        readers: over(path::READERS),
        ingest: over(INGEST.metric),
        errors: over(FRAME_ERRORS.metric),
        publisher: over(PUBLISHER.metric),
    };
    if readings.ready.is_empty() {
        return None;
    }
    let asked: Vec<(&String, f64)> = readings
        .ready
        .keys()
        .map(|series| (series, demand_for(series, &readings, context)))
        .filter(|(_, demand)| *demand >= MIN_DEMAND)
        .collect();
    let mut findings = Vec::new();
    for (series, demand) in &asked {
        let ready = &readings.ready[*series];
        let throughout = *demand == 1.0;
        let band = if throughout {
            READY.band
        } else {
            Band {
                degraded: Some(READY_DEGRADED_ON_DEMAND),
                ..READY.band
            }
        };
        let value = share(ready.summary.avg / demand);
        findings.push(Finding::new(READY.metric.name, health_below(value, band)));
        let received = readings.ingest.get(*series);
        if let Some(received) = received {
            let health = health_below(received.summary.avg, INGEST.band);
            findings.push(Finding::new(INGEST.metric.name, health));
        }
        if let Some(erring) = readings.errors.get(*series) {
            let health = health_above(erring.summary.avg, FRAME_ERRORS.band);
            findings.push(Finding::new(FRAME_ERRORS.metric.name, health));
        }
        // A publisher reads all a path receives, so only what it receives says how much that should be.
        let sent = context
            .published
            .then(|| readings.publisher.get(*series))
            .flatten();
        if let (Some(sent), Some(received)) = (sent, received)
            && received.summary.avg > 0.0
        {
            let value = sent.summary.avg / received.summary.avg;
            findings.push(Finding::new(
                PUBLISHER.metric.name,
                health_below(value, PUBLISHER.band),
            ));
        }
    }
    Some(Part {
        demanded: !asked.is_empty(),
        findings: worst_of_each(findings),
    })
}

/// The relay's finding: whether it had the exposure to give, and whether viewers fell behind where there are
/// viewers. None when nothing was reported of the relay; unknown when an agent from before only says what it carried.
fn relay_part(context: &ExposureContext, input: &Input, window: f64) -> Option<Part> {
    let announced = input.metrics.over(ANNOUNCED.metric, window);
    let carried = input.metrics.over(relay::INGEST_BITRATE, window);
    let egress = input.metrics.over(relay::EGRESS_BITRATE, window);
    if announced.is_empty() {
        if carried.is_empty() {
            return None;
        }
        return Some(Part {
            demanded: true,
            findings: vec![Finding::unknown(ANNOUNCED.metric.name)],
        });
    }
    // A pushed stream's relay is asked for only while someone publishes it, as long as it was there for a while.
    let asked: Vec<&Reading> = announced
        .iter()
        .filter(|reading| !context.pushed || reading.summary.avg >= MIN_DEMAND)
        .collect();
    let findings = asked
        .iter()
        .map(|reading| {
            let health = health_below(reading.summary.avg, ANNOUNCED.band);
            Finding::new(ANNOUNCED.metric.name, health)
        })
        .collect();
    let mut findings = worst_of_each(findings);
    if !asked.is_empty() && is_watched(&egress) {
        findings.push(check(&STALE, input));
    }
    Some(Part {
        demanded: !asked.is_empty(),
        findings,
    })
}

/// The uplink's findings, while the relay has the exposure and sends it on to viewers. None when it doesn't, or when
/// its publisher reported nothing of its uplink in the window.
fn uplink_part(input: &Input, window: f64) -> Option<Part> {
    let checks = [
        uplink::RTT,
        uplink::LOSS,
        uplink::HEADROOM,
        uplink::REPORTED,
    ];
    let reported = checks
        .iter()
        .any(|rule| !input.metrics.over(rule.metric, window).is_empty());
    if !reported {
        return None;
    }
    let announced = input.metrics.over(ANNOUNCED.metric, window);
    let egress = input.metrics.over(relay::EGRESS_BITRATE, window);
    let there = announced
        .iter()
        .any(|reading| reading.summary.avg >= MIN_DEMAND);
    if !there || !is_watched(&egress) {
        return None;
    }
    Some(Part {
        demanded: true,
        findings: checks.iter().map(|rule| check(rule, input)).collect(),
    })
}
