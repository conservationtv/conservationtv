//! The checks evaluators are made of (checks.ts): each reads one metric over a window and judges the worst of its
//! series against a band. A metric with no points in the window can't be judged: the finding is unknown.

use conservationtv_schema::health::{Band, CheckKind, CheckRule, Metric, Statistic};

use crate::{Finding, Health, Input, Reading};

/// Which way is worse.
#[derive(Clone, Copy)]
pub(crate) enum Worst {
    Least,
    Greatest,
}

/// A summary's value.
pub(crate) fn value_of(reading: &Reading, statistic: Statistic) -> f64 {
    let summary = &reading.summary;
    match statistic {
        Statistic::Min => summary.min,
        Statistic::Max => summary.max,
        Statistic::Avg => summary.avg,
        Statistic::Last => summary.last,
    }
}

/// The series whose `statistic` is the least or greatest, if any: the first of equals.
pub(crate) fn worst_of(
    readings: &[Reading],
    statistic: Statistic,
    worst: Worst,
) -> Option<&Reading> {
    let mut found: Option<&Reading> = None;
    for reading in readings {
        let Some(current) = found else {
            found = Some(reading);
            continue;
        };
        let value = value_of(reading, statistic);
        let current = value_of(current, statistic);
        let worse = match worst {
            Worst::Least => value < current,
            Worst::Greatest => value > current,
        };
        if worse {
            found = Some(reading);
        }
    }
    found
}

/// A value's health against a floor: below its unhealthy threshold unhealthy, below only its degraded one degraded.
pub(crate) fn health_below(value: f64, band: Band) -> Health {
    if band.unhealthy.is_some_and(|threshold| value < threshold) {
        return Health::Unhealthy;
    }
    if band.degraded.is_some_and(|threshold| value < threshold) {
        return Health::Degraded;
    }
    Health::Healthy
}

/// A value's health against a ceiling: above its unhealthy threshold unhealthy, above only its degraded one degraded.
pub(crate) fn health_above(value: f64, band: Band) -> Health {
    if band.unhealthy.is_some_and(|threshold| value > threshold) {
        return Health::Unhealthy;
    }
    if band.degraded.is_some_and(|threshold| value > threshold) {
        return Health::Degraded;
    }
    Health::Healthy
}

/// The finding of a rule of the table (`checkOf`): a share by its mean, a ceiling by the series that went highest, a
/// floor by the one that went lowest.
pub(crate) fn check(rule: &CheckRule, input: &Input) -> Finding {
    let over = if rule.whole && rule.kind != CheckKind::Share {
        rule.over
    } else {
        input.window_of(rule.over)
    };
    let readings = input.metrics.over(rule.metric, over);
    let (statistic, worst) = match rule.kind {
        CheckKind::Share => (Statistic::Avg, Worst::Least),
        CheckKind::Ceiling => (rule.of, Worst::Greatest),
        CheckKind::Floor => (rule.of, Worst::Least),
    };
    let Some(reading) = worst_of(&readings, statistic, worst) else {
        return nothing_in(rule.metric);
    };
    let value = value_of(reading, statistic);
    let health = match rule.kind {
        CheckKind::Ceiling => health_above(value, rule.band),
        CheckKind::Share | CheckKind::Floor => health_below(value, rule.band),
    };
    Finding::new(rule.metric.name, health)
}

/// A finding of nothing to judge `metric` by in the window.
pub(crate) fn nothing_in(metric: Metric) -> Finding {
    Finding::unknown(metric.name)
}
