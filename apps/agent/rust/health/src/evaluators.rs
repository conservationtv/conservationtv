//! A reporter's opinion of each kind of subject judged by its own reports, against what the topology expects of it,
//! its kind's context (evaluators.ts). What is switched off is `off` and what nothing asks for is `idle`, neither
//! judged; a hop that passes on what it is given is judged by how much of that it passed on.

use conservationtv_schema::health::{
    self as rules, Band, CheckKind, CheckRule, FreeShareRule, Metric, Statistic,
};
use conservationtv_schema::reports::{SubjectKind, subject};

use crate::checks::{Worst, check, health_below, nothing_in, worst_of};
use crate::{Finding, Health, Input, Verdict};

pub use crate::exposure::ExposureContext;

/// What a device is: a camera, with its state, or any other device (an agent's machine).
#[derive(Debug, Clone, PartialEq)]
pub struct DeviceContext {
    pub camera: bool,
    /// A camera's state; None for any other device.
    pub camera_state: Option<String>,
}

/// What an output's programme is meant to be: the frames a second it encodes at.
#[derive(Debug, Clone, PartialEq)]
pub struct ProgramContext {
    pub fps: f64,
}

/// The output a part of it sends the programme of.
#[derive(Debug, Clone, PartialEq)]
pub struct OutputPart {
    pub output_id: String,
}

/// An output's forward: the output it forwards, and whether it is switched on.
#[derive(Debug, Clone, PartialEq)]
pub struct ForwardContext {
    pub output_id: String,
    pub enabled: bool,
}

/// Whether a channel should be live: whether any output's forward to it is switched on.
#[derive(Debug, Clone, PartialEq)]
pub struct ChannelContext {
    pub forwarded: bool,
}

/// A subject judged by its own reports, as its kind and what the topology expects of it.
#[derive(Debug, Clone, PartialEq)]
pub enum Context {
    Device(DeviceContext),
    Exposure(ExposureContext),
    Program(ProgramContext),
    Forward(ForwardContext),
    Preview(OutputPart),
    Recorder,
    Channel(ChannelContext),
}

/// A kind of subject judged by its own reports. A network, an agent or a stream is judged by its parts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JudgedKind {
    Device,
    Exposure,
    Program,
    Forward,
    Preview,
    Recorder,
    Channel,
}

/// The subject's kind, the part of its ID before the colon, if it is one judged by its own reports.
pub fn judged_kind_of(subject_id: &str) -> Option<JudgedKind> {
    let (kind, _) = subject_id.split_once(':')?;
    Some(match SubjectKind::parse(kind)? {
        SubjectKind::Device => JudgedKind::Device,
        SubjectKind::Exposure => JudgedKind::Exposure,
        SubjectKind::Program => JudgedKind::Program,
        SubjectKind::Forward => JudgedKind::Forward,
        SubjectKind::Preview => JudgedKind::Preview,
        SubjectKind::Recorder => JudgedKind::Recorder,
        SubjectKind::Channel => JudgedKind::Channel,
        _ => return None,
    })
}

/// The verdict of a subject with `context`.
pub fn evaluate(context: &Context, input: &Input) -> Verdict {
    match context {
        Context::Device(device) => evaluate_device(device, input),
        Context::Exposure(exposure) => crate::exposure::evaluate(exposure, input),
        Context::Program(program) => evaluate_program(program, input),
        Context::Forward(forward) if !forward.enabled => {
            Verdict::inactive(crate::Activity::Off, "enabled")
        }
        Context::Forward(forward) => Verdict::of(vec![
            check(&rules::forward::CONNECTED, input),
            sends_programme(rules::forward::EGRESS, &forward.output_id, input),
        ]),
        Context::Preview(preview) => Verdict::of(vec![
            check(&rules::preview::CONNECTED, input),
            sends_programme(rules::preview::EGRESS, &preview.output_id, input),
        ]),
        Context::Recorder => Verdict::of(vec![check(&rules::recorder::ACTIVE, input)]),
        Context::Channel(channel) if !channel.forwarded => {
            Verdict::inactive(crate::Activity::Off, "forwarded")
        }
        Context::Channel(_) => Verdict::of(vec![check(&rules::channel::LIVE, input)]),
    }
}

/// An agent's machine, by what it reports of itself, or a camera, by what an agent's probe of it finds; a camera
/// switched off isn't judged.
fn evaluate_device(device: &DeviceContext, input: &Input) -> Verdict {
    if !device.camera {
        return Verdict::of(vec![
            check(&rules::machine::CPU, input),
            free_share(&rules::machine::MEMORY, input),
            free_share(&rules::machine::DISK, input),
        ]);
    }
    if device
        .camera_state
        .as_deref()
        .is_some_and(|state| state != "enabled")
    {
        return Verdict::inactive(crate::Activity::Off, "state");
    }
    Verdict::of(vec![check(&rules::camera::REACHABLE, input)])
}

/// The free share of a capacity, from two metrics' last values in the window: the least free of the greatest
/// capacity. Nothing to judge without both, or with a capacity of nothing.
fn free_share(rule: &FreeShareRule, input: &Input) -> Finding {
    let over = input.window_of(rules::WINDOW);
    let frees = input.metrics.over(rule.free, over);
    let totals = input.metrics.over(rule.total, over);
    let free = worst_of(&frees, Statistic::Last, Worst::Least);
    let total = worst_of(&totals, Statistic::Last, Worst::Greatest);
    let (Some(free), Some(total)) = (free, total) else {
        return nothing_in(rule.free);
    };
    if total.summary.last <= 0.0 {
        return nothing_in(rule.free);
    }
    let value = free.summary.last / total.summary.last;
    Finding::new(rule.free.name, health_below(value, rule.band))
}

/// An output's programme: whether it is ready; then whether it was on the offline segment, which is degraded, and if
/// it was throughout, all there is to say; otherwise OBS's own checks too.
fn evaluate_program(program: &ProgramContext, input: &Input) -> Verdict {
    let mut findings = vec![check(&rules::program::READY, input)];
    let over = input.window_of(rules::WINDOW);
    let fallback = input.metrics.over(rules::program::FALLBACK, over);
    if let Some(offline) = worst_of(&fallback, Statistic::Avg, Worst::Greatest)
        && offline.summary.avg > 0.0
    {
        findings.push(Finding::new(
            rules::program::FALLBACK.name,
            Health::Degraded,
        ));
        if offline.summary.min == 1.0 {
            return Verdict::of(findings);
        }
    }
    // OBS's frame rate against the output's own: the band is of shares of it.
    let fps = rules::program::FPS;
    let scaled = |share: Option<f64>| share.map(|share| share * program.fps);
    let fps_rule = CheckRule {
        kind: CheckKind::Floor,
        metric: fps.metric,
        over: rules::WINDOW,
        of: Statistic::Avg,
        whole: false,
        band: Band {
            degraded: scaled(fps.band.degraded),
            unhealthy: scaled(fps.band.unhealthy),
        },
    };
    findings.extend([
        check(&fps_rule, input),
        check(&rules::program::RENDER_SKIPPED, input),
        check(&rules::program::OUTPUT_SKIPPED, input),
        check(&rules::program::CONGESTION, input),
        check(&rules::program::RECONNECTING, input),
    ]);
    Verdict::of(findings)
}

/// Whether a part of an output that sends the programme on sent what the programme received; without the
/// programme's own rate, whether it sent anything at all.
fn sends_programme(egress: Metric, output_id: &str, input: &Input) -> Finding {
    let over = input.window_of(rules::WINDOW);
    let program = input
        .metrics
        .about(&subject(SubjectKind::Program, output_id));
    let sent = input.metrics.over(egress, over);
    let received = program.over(rules::sends_programme::RECEIVED, over);
    let Some(sending) = worst_of(&sent, Statistic::Avg, Worst::Least) else {
        return nothing_in(egress);
    };
    let receiving = worst_of(&received, Statistic::Avg, Worst::Least)
        .filter(|receiving| receiving.summary.avg > 0.0);
    let Some(receiving) = receiving else {
        let anything = CheckRule {
            kind: CheckKind::Floor,
            metric: egress,
            over: rules::WINDOW,
            of: Statistic::Avg,
            whole: false,
            band: rules::sends_programme::ANYTHING,
        };
        return check(&anything, input);
    };
    let value = sending.summary.avg / receiving.summary.avg;
    Finding::new(
        egress.name,
        health_below(value, rules::sends_programme::BAND),
    )
}
