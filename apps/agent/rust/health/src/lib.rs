//! How a reporter's opinion of a subject is formed from its metrics: `@conservationtv/health` (packages/health), for
//! the agent to judge what it is about to report as the studio API would, and so know when something is news.
//!
//! The windows and thresholds are not written here: they are the TypeScript's table (`HEALTH_RULES`, rules.ts), which
//! `packages/schema` emits as JSON and `conservationtv_schema::health` generates as constants. What is written here is
//! how they are used, step for step as the TypeScript does:
//!
//! - this module: health and activity, findings and verdicts, and forming an opinion (evaluator.ts: `formOpinion`,
//!   the recovery window, `hysteresis`);
//! - [`checks`]: the checks evaluators are made of (checks.ts);
//! - [`evaluators`]: one evaluator per kind of subject, against its context (evaluators.ts);
//! - `exposure`: a delivery's evaluator (exposure.ts).
//!
//! Only what decides an opinion is ported: a finding here is its check and its health, without the sentence the
//! studio API writes for people, and an opinion is not kept, only compared with the last.

mod checks;
pub mod evaluators;
mod exposure;

use std::collections::BTreeMap;

pub use conservationtv_schema::health::Metric;
use conservationtv_schema::health::{RECOVERY_WINDOW, settle};
pub use evaluators::{
    ChannelContext, Context, DeviceContext, ExposureContext, ForwardContext, JudgedKind,
    OutputPart, ProgramContext, judged_kind_of,
};

/// How well a subject does its job, from least to most severe once known. `Unknown` is having nothing to judge by,
/// which never outweighs a judgement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Health {
    Healthy,
    Degraded,
    Unhealthy,
    Unknown,
}

impl Health {
    fn severity(self) -> u8 {
        match self {
            Self::Unknown => 0,
            Self::Healthy => 1,
            Self::Degraded => 2,
            Self::Unhealthy => 3,
        }
    }

    /// Whether this is worse than `other`.
    pub fn is_worse(self, other: Self) -> bool {
        self.severity() > other.severity()
    }

    /// Well enough to have recovered: healthy or degraded.
    fn is_well(self) -> bool {
        matches!(self, Self::Healthy | Self::Degraded)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Healthy => "healthy",
            Self::Degraded => "degraded",
            Self::Unhealthy => "unhealthy",
            Self::Unknown => "unknown",
        }
    }
}

/// The worst of `healths`: unknown only when none is known, and when there are none.
pub fn worst_health(healths: impl IntoIterator<Item = Health>) -> Health {
    healths.into_iter().fold(Health::Unknown, |worst, health| {
        if health.is_worse(worst) {
            health
        } else {
            worst
        }
    })
}

/// Whether a subject is meant to be working now: `Active` is judged, `Idle` (nothing asks for it) and `Off`
/// (switched off) are not.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Activity {
    Active,
    Idle,
    Off,
}

impl Activity {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Idle => "idle",
            Self::Off => "off",
        }
    }
}

/// One check's judgement of a subject: what was checked, such as a metric's name, and its health.
#[derive(Debug, Clone, PartialEq)]
pub struct Finding {
    pub check: String,
    pub health: Health,
}

impl Finding {
    fn new(check: &str, health: Health) -> Self {
        Self {
            check: check.to_owned(),
            health,
        }
    }

    /// A finding of nothing to judge by.
    fn unknown(check: &str) -> Self {
        Self::new(check, Health::Unknown)
    }
}

/// What an evaluation concluded, and why.
#[derive(Debug, Clone, PartialEq)]
pub struct Verdict {
    pub health: Health,
    pub activity: Activity,
    pub findings: Vec<Finding>,
}

impl Verdict {
    /// The worst of `findings`, of something active.
    fn of(findings: Vec<Finding>) -> Self {
        let health = worst_health(findings.iter().map(|finding| finding.health));
        Self {
            health,
            activity: Activity::Active,
            findings,
        }
    }

    /// Something that isn't judged, and the check that says why.
    fn inactive(activity: Activity, check: &str) -> Self {
        Self {
            health: Health::Unknown,
            activity,
            findings: vec![Finding::unknown(check)],
        }
    }
}

/// What a summary of a series' points over a window says.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Summary {
    pub min: f64,
    pub max: f64,
    pub avg: f64,
    pub last: f64,
}

/// Metric dimensions, such as a path's rendition.
pub type Dimensions = BTreeMap<String, String>;

/// One series of a metric, as read over a window: a summary of its points there.
#[derive(Debug, Clone, PartialEq)]
pub struct Reading {
    pub series_id: String,
    pub dimensions: Dimensions,
    pub summary: Summary,
}

/// One reporter's metrics about one subject, as of the evaluation's time.
pub trait Metrics {
    /// Each series of `metric` with points in the last `seconds`, summarised as one; a series with none is absent.
    fn over(&self, metric: Metric, seconds: f64) -> Vec<Reading>;
    /// The same reporter's metrics about another subject, as of the same time.
    fn about(&self, subject_id: &str) -> Box<dyn Metrics + '_>;
}

/// What an evaluator judges: the reporter's metrics, and the most seconds back to judge, when fewer than a check
/// would (while the subject is recovering, or held its health for less).
pub struct Input<'a> {
    pub metrics: &'a dyn Metrics,
    pub window: Option<f64>,
}

impl Input<'_> {
    /// The seconds back a check judges: all it asks for, or fewer.
    fn window_of(&self, over: f64) -> f64 {
        self.window.map_or(over, |window| over.min(window))
    }
}

/// A change of health seen but not yet settled on, and since when (milliseconds since the epoch).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Pending {
    pub health: Health,
    pub since: f64,
}

/// A reporter's opinion of a subject: what it was last formed as, which the next is formed from. Times are
/// milliseconds since the epoch.
#[derive(Debug, Clone, PartialEq)]
pub struct Opinion {
    pub health: Health,
    pub activity: Activity,
    pub findings: Vec<Finding>,
    /// Since when it has held its health.
    pub since: f64,
    pub pending: Option<Pending>,
}

/// What an opinion settles on.
struct Settled {
    health: Health,
    since: f64,
    pending: Option<Pending>,
}

/// Judge, then settle: the opinion of a subject with `context` as of `at`, from `previous` (formOpinion).
///
/// Going idle or off, or coming back, is a fact about the subject, not a judgement that might flap: taken at once,
/// and what follows is settled as a first opinion. So is a recovery: it is judged over a short window of its own,
/// which is the time it has held for.
pub fn form_opinion(
    context: &Context,
    metrics: &dyn Metrics,
    previous: Option<&Opinion>,
    at: f64,
) -> Opinion {
    let was_active = previous.is_some_and(|previous| previous.activity == Activity::Active);
    let recovered = if was_active {
        recovery(context, metrics, previous)
    } else {
        None
    };
    let judged_recovery = recovered.is_some();
    let verdict = recovered.unwrap_or_else(|| {
        let window = established_window(previous, at);
        evaluators::evaluate(context, &Input { metrics, window })
    });
    let settled = match previous {
        Some(previous)
            if verdict.activity == Activity::Active && was_active && !judged_recovery =>
        {
            hysteresis(context, &verdict, previous, at)
        }
        _ => first_opinion(&verdict, previous, at),
    };
    Opinion {
        health: settled.health,
        activity: verdict.activity,
        findings: verdict.findings,
        since: settled.since,
        pending: settled.pending,
    }
}

/// The verdict of a subject that was unwell and has been better for the recovery window, judged over that alone.
fn recovery(
    context: &Context,
    metrics: &dyn Metrics,
    previous: Option<&Opinion>,
) -> Option<Verdict> {
    let previous = previous?;
    if matches!(previous.health, Health::Healthy | Health::Unknown) {
        return None;
    }
    let input = Input {
        metrics,
        window: Some(RECOVERY_WINDOW),
    };
    let recent = evaluators::evaluate(context, &input);
    let better = recent.activity == Activity::Active
        && recent.health.is_well()
        && previous.health.is_worse(recent.health);
    better.then_some(recent)
}

/// The most seconds back an opinion is judged over: as long as it has held its health, and the recovery window
/// before that. None for a first opinion, judged over all a check asks for.
fn established_window(previous: Option<&Opinion>, at: f64) -> Option<f64> {
    previous.map(|previous| (at - previous.since) / 1000.0 + RECOVERY_WINDOW)
}

/// A verdict taken as it is: since now, unless the opinion already held just that.
fn first_opinion(verdict: &Verdict, previous: Option<&Opinion>, at: f64) -> Settled {
    let same = previous.filter(|previous| {
        previous.health == verdict.health && previous.activity == verdict.activity
    });
    Settled {
        health: verdict.health,
        since: same.map_or(at, |previous| previous.since),
        pending: None,
    }
}

/// Take a verdict once it has held long enough: a worse one after the kind's `worsenAfter` seconds, a better one
/// after `recoverAfter`. The same health as before holds, and clears any change seen; a different one is pending from
/// when a change in the same direction was first seen, or from now.
fn hysteresis(context: &Context, verdict: &Verdict, previous: &Opinion, at: f64) -> Settled {
    if verdict.health == previous.health {
        return Settled {
            health: verdict.health,
            since: previous.since,
            pending: None,
        };
    }
    let (worsen_after, recover_after) = match context {
        Context::Channel(_) => (
            conservationtv_schema::health::channel::WORSEN_AFTER,
            settle::RECOVER_AFTER,
        ),
        _ => (settle::WORSEN_AFTER, settle::RECOVER_AFTER),
    };
    let worsening = verdict.health.is_worse(previous.health);
    let held = previous
        .pending
        .filter(|pending| pending.health.is_worse(previous.health) == worsening)
        .map_or(at, |pending| pending.since);
    let wait = if worsening {
        worsen_after
    } else {
        recover_after
    };
    if (at - held) / 1000.0 >= wait {
        return Settled {
            health: verdict.health,
            since: at,
            pending: None,
        };
    }
    Settled {
        health: previous.health,
        since: previous.since,
        pending: Some(Pending {
            health: verdict.health,
            since: held,
        }),
    }
}
