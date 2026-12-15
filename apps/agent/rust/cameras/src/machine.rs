//! What the agent knows of one camera it controls (camera-machine.ts): control.rs keeps one for each. Everything that
//! changes is an event below, and each event says what changed and when: the machine never reads the clock, and never
//! talks to the camera itself. What has to happen because of a change (asking the camera something, telling it to do
//! something, logging) is an effect the change asks for, run once the change is made (store.rs), which reports back as
//! another event. The timers are not kept by the machine at all: what it should be woken for, and when, is read off its
//! state ([`alarms_of`]), and the store keeps the timer that says so. So [`transition`] says everything the camera's
//! control does, with nothing sent to the camera and no time passing.
//!
//! A camera's context holds five things, each a small machine of its own:
//!
//! ```text
//!   life     whether the camera is still controlled here. One that is let go while it may be moving is stopped first,
//!            on the axes it may be moving on, and sent the stop again every DRIVE_TIMEOUT until it takes one, for up
//!            to RELEASE_STOPS: nothing else will ever stop it, since a camera keeps moving until it is told:
//!
//!              controlled ── released, not being driven; or disposed of ─────────────────────────▶ released
//!                   │                                                                                  ▲
//!                   └── released while being driven ──▶ releasing ── its stop taken, or given up on ───┘
//!                                                        │  ▲         (or abandoned to a new registration)
//!                                                        └──┘ its stop not taken: sent again (retryDue)
//!
//!            One let go of with a stop it never took is `released` as maybe `moving` on its axes: when a new
//!            registration replaces it, that one stops trying (`abandoned`), and the new one is `adopted` as being
//!            driven on those axes with its deadline come, and so stopped at once.
//!
//!   hold     who is at the camera's controls. A person's command takes the camera, from anyone, until HOLD after it;
//!            automation's command neither takes it nor renews it, and is turned away while someone other than
//!            whoever sent it holds it. The hold ends at its time, as an event of its own, so the status and whoever
//!            watches hear that nobody holds the camera when it happens:
//!
//!              free ── a person's command ──▶ held(peer, until) ── until passes ──▶ free
//!                                               │  ▲
//!                                               └──┘ a person's command: theirs, until HOLD from now
//!
//!   drive    whether the camera may be moving on a `drive`, on which axes, and so has a stop coming. Each axis moves
//!            on its own: a drive on one carries on through a move to a place on another (`moved_axes`), so a drive is
//!            sent naming only the axes it moves and those it stops, and a stop names only the axes that may be
//!            moving. A drive is taken to reach the camera whether or not it answers: one that times out may have got
//!            there all the same. So sending one arms the deadline, far enough off to cover its answer, and adds its
//!            axes to those that may be moving; its answer, either way, sets the deadline to DRIVE_TIMEOUT from then,
//!            and when the camera took it, its axes are the only ones still moving. Only a later move or stop the
//!            camera took, carried out after the drive, says an axis is no longer driven, and only the axes it moved;
//!            one that failed says nothing, and neither does setting an option or running an action. A deadline that
//!            passes stops the axes that may be moving, and a stop the camera doesn't take is tried again after
//!            another DRIVE_TIMEOUT, for as long as the camera is controlled:
//!
//!              idle ── drive sent ──▶ driving(deadline, axes) ── deadline passes ──▶ stopping(axes) ── taken ──▶ idle
//!                ▲     (or adopted)    │  ▲     ▲                                    │
//!                │                     │  │     └────────── stop not taken ──────────┘
//!                │                     │  └─ drive sent, or the latest one answered (or not): a new deadline
//!                └── a move or stop sent later than the last drive (or stop) is taken, ──┘   (from stopping too)
//!                    and no axis is left moving
//!
//!            Commands are numbered as they are sent (`seq`), and are taken to reach the camera in that order: the
//!            drive that counts is the last one sent, and a command replaces it only if it was sent after it.
//!
//!   watch    the camera's state while anyone watches it: asked every WATCH_INTERVAL (DRIVEN_INTERVAL while it may be
//!            moving), its options every OPTIONS_EVERY asks, and both at once after a command, which may have changed
//!            them. The state told is the last that differed from the one before (in position, options or holder),
//!            replayed to whoever starts watching; a change of holder is told when it happens:
//!
//!              unwatched ── a watcher joins ──▶ asking ── answered, or not ──▶ resting
//!                  ▲                            ▲  │  (a command meanwhile:        │
//!                  │                            │  └── asked again at once)       │
//!                  │                            └──── rest ends, or a command ────┘
//!                  └───────────── the last watcher leaves, from either ──────────────
//!
//!   capabilities  what the camera can do, asked once and again each time it is wanted until it answers:
//!
//!              unknown ── wanted ──▶ asking ── answered ──▶ known
//!                 ▲                    │
//!                 └─── not answered ───┘
//! ```

use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;

use crate::contract::{
    Axes, CameraAxis, CameraCapabilities, CameraCommand, CameraGrantPriority, CameraOptionValues,
    CameraPosition, CommandKind, driven_axes, moved_axes,
};
use crate::driver::CameraError;

/// How long a camera has to do what it is told, or to say where it is.
pub const CAMERA_TIMEOUT: Duration = Duration::from_millis(5_000);
/// How long after a person's last command the camera is still theirs.
pub const HOLD: Duration = Duration::from_millis(15_000);
/// How long a `drive` moves the camera without being repeated.
pub const DRIVE_TIMEOUT: Duration = Duration::from_millis(1_500);
/// How often a watched camera is asked where it is.
pub const WATCH_INTERVAL: Duration = Duration::from_millis(1_000);
/// How often while it is being driven, so whoever follows it sees it move rather than jump.
pub const DRIVEN_INTERVAL: Duration = Duration::from_millis(250);
/// How many of those asks pass between asking what its options are set to, which change far less.
pub const OPTIONS_EVERY: u32 = 5;
/// How long a camera let go of while it may be moving is still sent stops, until one is taken.
pub const RELEASE_STOPS: Duration = Duration::from_millis(5 * 60_000);
/// The axes a `stop` command stops: every one, but focus only while it is driven (see `CameraDriver::stop`).
const STOPPED_AXES: [CameraAxis; 3] = [CameraAxis::Pan, CameraAxis::Tilt, CameraAxis::Zoom];

const fn ms(duration: Duration) -> i64 {
    duration.as_millis() as i64
}

/// Epoch milliseconds now.
pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// Epoch milliseconds as ISO 8601, as JavaScript's `toISOString` writes it.
pub fn iso(at: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(at)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Who is at a camera's controls, and until when unless they go on.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraHolder {
    /// The endpoint ID of their device.
    pub peer: String,
    /// ISO 8601.
    pub expires_at: String,
}

/// A camera as it is now: where it points, what its options are set to, and who holds it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraControlState {
    pub position: CameraPosition,
    pub options: CameraOptionValues,
    pub holder: Option<CameraHolder>,
    /// ISO 8601.
    pub observed_at: String,
}

/// Whether the camera is controlled here, being let go of, or let go.
#[derive(Debug, Clone, PartialEq)]
pub enum Life {
    Controlled,
    Releasing {
        /// The latest stop it was let go with.
        seq: u64,
        /// The axes it may be moving on, which each stop names.
        axes: Vec<CameraAxis>,
        /// How many stops it has been sent.
        tries: u32,
        /// Epoch milliseconds: when the stop is sent again, after one it didn't take; `None` while one is on its way.
        retry_at: Option<i64>,
        /// Epoch milliseconds: when it is given up on, as left moving.
        until: i64,
    },
    Released {
        /// The axes it may still be moving on, let go of with a stop it didn't take: none when it was stopped.
        moving: Vec<CameraAxis>,
    },
}

/// Who is at the camera's controls.
#[derive(Debug, Clone, PartialEq)]
pub enum Hold {
    Free,
    Held {
        /// The endpoint ID of their device.
        peer: String,
        /// Epoch milliseconds.
        until: i64,
    },
}

/// Whether the camera may be moving on a drive, and so has a stop coming.
#[derive(Debug, Clone, PartialEq)]
pub enum Drive {
    Idle,
    Driving {
        /// The command after which it may be moving: the latest drive sent, or the agent's stop it didn't take.
        since: u64,
        /// Epoch milliseconds: when it is stopped unless a drive or a command comes first.
        deadline: i64,
        /// The axes it may be moving on: those a drive moved, until a later drive or move the camera took says
        /// otherwise.
        axes: Vec<CameraAxis>,
        /// The axes the latest drive moves: once the camera takes it, those are the only ones still moving.
        latest: Vec<CameraAxis>,
    },
    Stopping {
        /// The agent's own stop, sent when the deadline passed.
        seq: u64,
        /// The axes it stops.
        axes: Vec<CameraAxis>,
    },
}

/// What a watch keeps between one ask and the next.
#[derive(Debug, Clone, PartialEq)]
pub struct Watching {
    pub watchers: u32,
    /// How many asks it has made: every `OPTIONS_EVERY`th reads the options too.
    pub asks: u32,
    /// What the options were last read as.
    pub options: CameraOptionValues,
    /// The state last told, replayed to whoever starts watching: `None` until the camera first answers.
    pub told: Option<CameraControlState>,
}

/// Whether anyone watches the camera, and where the asking is.
#[derive(Debug, Clone, PartialEq)]
pub enum Watch {
    Unwatched,
    Asking {
        watching: Watching,
        /// This ask, by which its answer is told from a stale one.
        seq: u64,
        /// A command was carried out since this ask was made: the camera is asked again at once, its options too.
        stale: bool,
    },
    Resting {
        watching: Watching,
        /// Epoch milliseconds: when the rest began. How long it lasts depends on whether the camera is being driven.
        since: i64,
    },
}

/// What the camera can do, as far as it has said.
#[derive(Debug, Clone, PartialEq)]
pub enum Capabilities {
    Unknown,
    Asking,
    Known(CameraCapabilities),
}

#[derive(Debug, Clone, PartialEq)]
pub struct CameraContext {
    /// The camera's ID.
    pub id: String,
    /// The last number given to a command or an ask, in the order they were sent.
    pub seq: u64,
    pub life: Life,
    pub hold: Hold,
    pub drive: Drive,
    pub watch: Watch,
    pub capabilities: Capabilities,
}

impl CameraContext {
    /// A camera's context when it is first controlled.
    pub fn initial(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            seq: 0,
            life: Life::Controlled,
            hold: Hold::Free,
            drive: Drive::Idle,
            watch: Watch::Unwatched,
            capabilities: Capabilities::Unknown,
        }
    }

    pub fn controlled(&self) -> bool {
        matches!(self.life, Life::Controlled)
    }
}

/// How a command came out: carried out, failed at the camera, turned away for the hold, or the camera let go of.
#[derive(Debug, Clone)]
pub enum Outcome {
    Done,
    Failed(CameraError),
    Held,
    Gone,
}

/// What happens to a camera.
#[derive(Debug, Clone)]
pub enum CameraEvent {
    /// A command its grant admits is sent to the camera: `Settled` says how it came out.
    Commanded {
        id: String,
        command: CameraCommand,
        peer: String,
        priority: CameraGrantPriority,
        at: i64,
    },
    /// The camera carried out a command.
    CommandSucceeded {
        id: String,
        seq: u64,
        kind: CommandKind,
        moved: Vec<CameraAxis>,
        at: i64,
    },
    /// The camera didn't carry out a command, or didn't say it had in time.
    CommandFailed {
        id: String,
        seq: u64,
        kind: CommandKind,
        error: CameraError,
        at: i64,
    },
    /// The drive's deadline came.
    DeadlinePassed { at: i64 },
    /// The camera took the agent's own stop.
    HaltSucceeded { seq: u64 },
    /// The camera didn't take the agent's own stop, or didn't say it had in time.
    HaltFailed {
        seq: u64,
        error: CameraError,
        at: i64,
    },
    /// The hold's time came.
    HoldLapsed { at: i64 },
    /// Someone starts watching the camera.
    WatcherJoined,
    /// Someone stops watching it.
    WatcherLeft,
    /// The watch's rest came to its end.
    RestEnded { at: i64 },
    /// The camera said where it points, and what its options are set to when it was asked that too.
    Answered {
        seq: u64,
        position: CameraPosition,
        options: Option<CameraOptionValues>,
        at: i64,
    },
    /// The camera didn't say where it points.
    Unanswered { seq: u64, at: i64 },
    /// What the camera can do is wanted.
    CapabilitiesWanted,
    /// The camera said what it can do.
    CapabilitiesAnswered { capabilities: CameraCapabilities },
    /// The camera didn't say what it can do.
    CapabilitiesUnanswered { error: CameraError },
    /// The camera is no longer controlled here: it is stopped if it may be moving, and forgotten.
    Released { at: i64 },
    /// Everything stops now, the camera with nothing more said to it.
    Disposed,
    /// It may be moving on a drive given under the registration this one replaces, whose stop it didn't take.
    Adopted { axes: Vec<CameraAxis>, at: i64 },
    /// The time to send a stop again came, while it is being let go of.
    RetryDue { at: i64 },
    /// Its new registration stops it instead: one being let go of is left as maybe moving, and stops trying.
    Abandoned,
}

/// What a change asks to be done once it is made: each reports back as an event.
#[derive(Debug, Clone)]
pub enum Effect {
    /// Send the command, as it is sent, to the camera: a stop stops `moved`.
    Carry {
        id: String,
        seq: u64,
        kind: CommandKind,
        sent: CameraCommand,
        moved: Vec<CameraAxis>,
    },
    /// Have the camera stopped on these axes on the agent's own account, as command `seq`.
    Halt { seq: u64, axes: Vec<CameraAxis> },
    /// Ask the camera where it points, and its options too when `options`.
    Ask { seq: u64, options: bool },
    /// Ask the camera what it can do.
    AskCapabilities,
    /// Say something went wrong.
    Error(String),
    /// Say something may be wrong.
    Warn(String),
}

/// What a change tells whoever listens.
#[derive(Debug, Clone)]
pub enum Emitted {
    /// How a command came out.
    Settled { id: String, outcome: Outcome },
}

/// What a change asks to be done, and what it tells.
#[derive(Debug, Default)]
pub struct Step {
    pub effects: Vec<Effect>,
    pub emitted: Vec<Emitted>,
}

/// Whether a command from this peer, at this priority, is turned away for someone else holding the camera at `at`.
pub fn held_against(hold: &Hold, peer: &str, priority: CameraGrantPriority, at: i64) -> bool {
    match hold {
        _ if priority == CameraGrantPriority::Operator => false,
        Hold::Free => false,
        Hold::Held {
            peer: holder,
            until,
        } => *until > at && holder != peer,
    }
}

/// The hold as it stands at `at`: one whose time has come is over, even if its event hasn't come yet.
fn standing(hold: &Hold, at: i64) -> Hold {
    match hold {
        Hold::Held { until, .. } if *until <= at => Hold::Free,
        hold => hold.clone(),
    }
}

/// The holder as the camera's state says it.
pub fn holder_of(hold: &Hold) -> Option<CameraHolder> {
    match hold {
        Hold::Free => None,
        Hold::Held { peer, until } => Some(CameraHolder {
            peer: peer.clone(),
            expires_at: iso(*until),
        }),
    }
}

/// The camera's state from what it said, and who holds it.
pub fn state_of(
    position: CameraPosition,
    options: CameraOptionValues,
    hold: &Hold,
    at: i64,
) -> CameraControlState {
    CameraControlState {
        position,
        options,
        holder: holder_of(hold),
        observed_at: iso(at),
    }
}

/// Whether two states say different things: anything but the times.
fn news(state: &CameraControlState, before: Option<&CameraControlState>) -> bool {
    let Some(before) = before else { return true };
    state.position != before.position
        || state.options != before.options
        || state.holder.as_ref().map(|holder| &holder.peer)
            != before.holder.as_ref().map(|holder| &holder.peer)
}

/// The state told to whoever watches the camera, if anyone does and it has answered.
pub fn told_of(context: &CameraContext) -> Option<&CameraControlState> {
    match &context.watch {
        Watch::Unwatched => None,
        Watch::Asking { watching, .. } | Watch::Resting { watching, .. } => watching.told.as_ref(),
    }
}

fn watching_mut(watch: &mut Watch) -> Option<&mut Watching> {
    match watch {
        Watch::Unwatched => None,
        Watch::Asking { watching, .. } | Watch::Resting { watching, .. } => Some(watching),
    }
}

/// The context with the told state's holder brought up to date, when the holder changed: told at once.
fn retold(mut context: CameraContext) -> CameraContext {
    let holder = holder_of(&context.hold);
    let Some(watching) = watching_mut(&mut context.watch) else {
        return context;
    };
    let Some(told) = &mut watching.told else {
        return context;
    };
    let was = told.holder.as_ref().map(|holder| holder.peer.as_str());
    if was == holder.as_ref().map(|holder| holder.peer.as_str()) {
        return context;
    }
    told.holder = holder;
    context
}

/// The axes the camera may be moving on, as the drive stands.
fn axes_of(drive: &Drive) -> Vec<CameraAxis> {
    match drive {
        Drive::Idle => Vec::new(),
        Drive::Driving { axes, .. } | Drive::Stopping { axes, .. } => axes.clone(),
    }
}

fn without(axes: &[CameraAxis], gone: &[CameraAxis]) -> Vec<CameraAxis> {
    axes.iter()
        .copied()
        .filter(|axis| !gone.contains(axis))
        .collect()
}

fn union(axes: &[CameraAxis], more: &[CameraAxis]) -> Vec<CameraAxis> {
    let mut all = axes.to_vec();
    all.extend(without(more, axes));
    all
}

/// The drive after a drive's answer: the latest drive's answer sets the deadline from now, and when the camera took
/// it, the axes it moves are the only ones still moving: none, and the drive is over.
fn quieted(drive: Drive, seq: u64, at: i64, took: bool) -> Drive {
    let Drive::Driving {
        since,
        axes,
        latest,
        ..
    } = &drive
    else {
        return drive;
    };
    if *since != seq {
        return drive;
    }
    let axes: Vec<CameraAxis> = if took {
        axes.iter()
            .copied()
            .filter(|axis| latest.contains(axis))
            .collect()
    } else {
        axes.clone()
    };
    if axes.is_empty() {
        return Drive::Idle;
    }
    Drive::Driving {
        since: *since,
        deadline: at + ms(DRIVE_TIMEOUT),
        axes,
        latest: latest.clone(),
    }
}

/// The drive after the camera took a move or a stop sent after the drive (or the agent's stop): over on the axes it
/// moved, and over altogether once that leaves none.
fn replaced(drive: Drive, seq: u64, moved: &[CameraAxis]) -> Drive {
    let after = match &drive {
        Drive::Idle => return drive,
        Drive::Driving { since, .. } => *since,
        Drive::Stopping { seq, .. } => *seq,
    };
    if seq <= after {
        return drive;
    }
    let axes = without(&axes_of(&drive), moved);
    if axes.is_empty() {
        return Drive::Idle;
    }
    match drive {
        Drive::Driving {
            since,
            deadline,
            latest,
            ..
        } => Drive::Driving {
            since,
            deadline,
            axes,
            latest,
        },
        Drive::Stopping { seq, .. } => Drive::Stopping { seq, axes },
        Drive::Idle => Drive::Idle,
    }
}

/// The command as it is sent: a drive names only the axes it moves and those it stops, so a move to a place on any
/// other axis carries on; a stop stops every axis, focus only while it is driven.
fn sent_of(command: &CameraCommand, driven: &[CameraAxis]) -> CameraCommand {
    let CameraCommand::Drive(velocity) = command else {
        return command.clone();
    };
    let named = union(&driven_axes(velocity), driven);
    let mut sent = Axes::default();
    for axis in named {
        sent.set(axis, Some(velocity.get(axis).unwrap_or(0.0)));
    }
    CameraCommand::Drive(sent)
}

/// The axes a command, as it is sent, takes somewhere of its own or stops.
fn moved_by(command: &CameraCommand, driven: &[CameraAxis]) -> Vec<CameraAxis> {
    match command {
        CameraCommand::Stop => stop_axes(driven),
        command => moved_axes(command),
    }
}

/// The drive once a drive is sent: it may reach the camera however it is answered, so it has a stop coming from the
/// moment it is sent, far enough off to cover its answer, which brings the stop nearer; and the camera may be moving on
/// every axis it moves, and every axis it was moving on before. A drive that moves nothing, sent while nothing was
/// moving, changes nothing.
fn driving(drive: Drive, sent: &CameraCommand, seq: u64, at: i64) -> Drive {
    let latest = match sent {
        CameraCommand::Drive(velocity) => driven_axes(velocity),
        _ => Vec::new(),
    };
    let axes = union(&axes_of(&drive), &latest);
    if axes.is_empty() {
        return drive;
    }
    Drive::Driving {
        since: seq,
        deadline: at + ms(CAMERA_TIMEOUT) + ms(DRIVE_TIMEOUT),
        axes,
        latest,
    }
}

/// The axes a camera being let go of, or let go of, may still be moving on.
fn left_of(life: &Life) -> Vec<CameraAxis> {
    match life {
        Life::Controlled => Vec::new(),
        Life::Releasing { axes, .. } => axes.clone(),
        Life::Released { moving } => moving.clone(),
    }
}

/// The axes a `stop` command stops.
fn stop_axes(driven: &[CameraAxis]) -> Vec<CameraAxis> {
    union(&STOPPED_AXES, driven)
}

/// How long the watch rests between asks: less while the camera may be moving.
fn rest_of(drive: &Drive) -> i64 {
    if matches!(drive, Drive::Idle) {
        ms(WATCH_INTERVAL)
    } else {
        ms(DRIVEN_INTERVAL)
    }
}

/// What the store is to be woken for, and when (epoch milliseconds), as its state says.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CameraAlarms {
    /// The hold's end: `HoldLapsed`.
    pub hold: Option<i64>,
    /// The drive's deadline: `DeadlinePassed`.
    pub drive: Option<i64>,
    /// The watch's rest's end: `RestEnded`.
    pub watch: Option<i64>,
    /// The next stop, while it is being let go of: `RetryDue`.
    pub release: Option<i64>,
}

impl CameraAlarms {
    /// The earliest alarm set, if any is.
    pub fn earliest(&self) -> Option<i64> {
        [self.hold, self.drive, self.watch, self.release]
            .into_iter()
            .flatten()
            .min()
    }

    /// The events of the alarms due by `at`, in the order they are rung.
    pub fn due(&self, at: i64) -> Vec<CameraEvent> {
        let mut due = Vec::new();
        if self.hold.is_some_and(|when| when <= at) {
            due.push(CameraEvent::HoldLapsed { at });
        }
        if self.drive.is_some_and(|when| when <= at) {
            due.push(CameraEvent::DeadlinePassed { at });
        }
        if self.watch.is_some_and(|when| when <= at) {
            due.push(CameraEvent::RestEnded { at });
        }
        if self.release.is_some_and(|when| when <= at) {
            due.push(CameraEvent::RetryDue { at });
        }
        due
    }
}

/// Each part of the state that waits on the clock sets its own alarm, independently: a hold, a drive, a resting
/// watch, a stop being retried.
pub fn alarms_of(context: &CameraContext) -> CameraAlarms {
    let mut alarms = CameraAlarms::default();
    if let Hold::Held { until, .. } = &context.hold {
        alarms.hold = Some(*until);
    }
    if let Drive::Driving { deadline, .. } = &context.drive {
        alarms.drive = Some(*deadline);
    }
    if let Watch::Resting { since, .. } = &context.watch {
        alarms.watch = Some(since + rest_of(&context.drive));
    }
    if let Life::Releasing {
        retry_at: Some(retry_at),
        ..
    } = &context.life
    {
        alarms.release = Some(*retry_at);
    }
    alarms
}

/// Ask the camera where it points, and its options too when it is time to or `refresh` says so.
fn ask(
    mut context: CameraContext,
    watching: Watching,
    refresh: bool,
    step: &mut Step,
) -> CameraContext {
    let seq = context.seq + 1;
    let options = refresh || watching.asks.is_multiple_of(OPTIONS_EVERY);
    step.effects.push(Effect::Ask { seq, options });
    let watching = Watching {
        asks: watching.asks + 1,
        ..watching
    };
    context.seq = seq;
    context.watch = Watch::Asking {
        watching,
        seq,
        stale: false,
    };
    context
}

/// The watch after an ask came back: rest, or ask again at once if a command was carried out meanwhile.
fn asked(
    mut context: CameraContext,
    watching: Watching,
    stale: bool,
    at: i64,
    step: &mut Step,
) -> CameraContext {
    if stale {
        return ask(context, watching, true, step);
    }
    context.watch = Watch::Resting {
        watching,
        since: at,
    };
    context
}

/// The watch after a command was carried out: the camera asked again at once, its options too.
fn refreshed(mut context: CameraContext, step: &mut Step) -> CameraContext {
    match std::mem::replace(&mut context.watch, Watch::Unwatched) {
        Watch::Unwatched => context,
        Watch::Asking { watching, seq, .. } => {
            context.watch = Watch::Asking {
                watching,
                seq,
                stale: true,
            };
            context
        }
        Watch::Resting { watching, .. } => ask(context, watching, true, step),
    }
}

/// The context after `event`, with what it asks to be done and what it tells.
pub fn transition(context: &CameraContext, event: CameraEvent, step: &mut Step) -> CameraContext {
    let mut context = context.clone();
    let id = context.id.clone();
    match event {
        // A command is refused when the camera isn't controlled or another peer holds it; otherwise it takes the hold
        // (an operator's for a while), starts a drive if it is one, and is carried out as an effect that reports back.
        CameraEvent::Commanded {
            id: command_id,
            command,
            peer,
            priority,
            at,
        } => {
            if !context.controlled() {
                step.emitted.push(Emitted::Settled {
                    id: command_id,
                    outcome: Outcome::Gone,
                });
                return context;
            }
            if held_against(&context.hold, &peer, priority, at) {
                step.emitted.push(Emitted::Settled {
                    id: command_id,
                    outcome: Outcome::Held,
                });
                return context;
            }
            let seq = context.seq + 1;
            let kind = command.kind();
            let now = standing(&context.hold, at);
            let hold = if priority == CameraGrantPriority::Operator {
                Hold::Held {
                    peer,
                    until: at + ms(HOLD),
                }
            } else {
                now
            };
            let driven = axes_of(&context.drive);
            let sent = sent_of(&command, &driven);
            let moved = moved_by(&command, &driven);
            if kind == CommandKind::Drive {
                context.drive = driving(context.drive, &sent, seq, at);
            }
            step.effects.push(Effect::Carry {
                id: command_id,
                seq,
                kind,
                sent,
                moved,
            });
            context.seq = seq;
            context.hold = hold;
            retold(context)
        }
        CameraEvent::CommandSucceeded {
            id: command_id,
            seq,
            kind,
            moved,
            at,
        } => {
            step.emitted.push(Emitted::Settled {
                id: command_id,
                outcome: Outcome::Done,
            });
            if !context.controlled() {
                return context;
            }
            if kind == CommandKind::Drive {
                context.drive = quieted(context.drive, seq, at, true);
                return context;
            }
            // Whoever follows the camera hears what the command changed at once, not at the watch's next turn. A
            // `drive` is repeated many times a second, and the camera's position as it moves is told by the watch's own
            // pace. Setting an option or running an action doesn't stop a camera that is turning: only a move or a
            // stop does.
            if kind != CommandKind::Configure && kind != CommandKind::Run {
                context.drive = replaced(context.drive, seq, &moved);
            }
            refreshed(context, step)
        }
        CameraEvent::CommandFailed {
            id: command_id,
            seq,
            kind,
            error,
            at,
        } => {
            step.emitted.push(Emitted::Settled {
                id: command_id,
                outcome: Outcome::Failed(error),
            });
            if !context.controlled() || kind != CommandKind::Drive {
                return context;
            }
            context.drive = quieted(context.drive, seq, at, false);
            context
        }
        CameraEvent::DeadlinePassed { at } => {
            let Drive::Driving { deadline, axes, .. } = &context.drive else {
                return context;
            };
            if !context.controlled() || *deadline > at {
                return context;
            }
            let seq = context.seq + 1;
            let axes = axes.clone();
            step.effects.push(Effect::Halt {
                seq,
                axes: axes.clone(),
            });
            context.seq = seq;
            context.drive = Drive::Stopping { seq, axes };
            context
        }
        // The stop the camera was let go with ends the release; the one its deadline sent ends the drive, unless a
        // drive was sent after it. Any other stop's answer is stale.
        CameraEvent::HaltSucceeded { seq } => {
            if matches!(&context.life, Life::Releasing { seq: releasing, .. } if *releasing == seq)
            {
                context.life = Life::Released { moving: Vec::new() };
                return context;
            }
            if matches!(&context.drive, Drive::Stopping { seq: stopping, .. } if *stopping == seq) {
                context.drive = Drive::Idle;
            }
            context
        }
        CameraEvent::HaltFailed { seq, error, at } => {
            let releasing = matches!(&context.life, Life::Releasing { seq: releasing, .. } if *releasing == seq);
            let stopping =
                matches!(&context.drive, Drive::Stopping { seq: stopping, .. } if *stopping == seq);
            if !releasing && !stopping {
                return context;
            }
            if let Life::Releasing {
                axes,
                tries,
                until,
                retry_at,
                ..
            } = &mut context.life
            {
                // Tried again until it is taken, or given up on: told once when it first fails, and once when given
                // up on.
                if at >= *until {
                    let moving = axes.clone();
                    step.effects.push(Effect::Error(format!(
                        "Camera {id} was let go of still moving: {error}"
                    )));
                    context.life = Life::Released { moving };
                    return context;
                }
                if *tries == 1 {
                    step.effects.push(Effect::Error(format!(
                        "Camera {id} could not be stopped, trying again: {error}"
                    )));
                }
                *retry_at = Some(at + ms(DRIVE_TIMEOUT));
                return context;
            }
            step.effects.push(Effect::Error(format!(
                "Camera {id} could not be stopped: {error}"
            )));
            // A stop the camera didn't take leaves it as it was after the drive: stopped again at the next deadline.
            if let Drive::Stopping { axes, .. } = &context.drive {
                let axes = axes.clone();
                context.drive = Drive::Driving {
                    since: seq,
                    deadline: at + ms(DRIVE_TIMEOUT),
                    latest: axes.clone(),
                    axes,
                };
            }
            context
        }
        CameraEvent::HoldLapsed { at } => {
            let hold = standing(&context.hold, at);
            if hold == context.hold {
                return context;
            }
            context.hold = hold;
            retold(context)
        }
        CameraEvent::WatcherJoined => {
            if !context.controlled() {
                return context;
            }
            if let Some(watching) = watching_mut(&mut context.watch) {
                watching.watchers += 1;
                return context;
            }
            let watching = Watching {
                watchers: 1,
                asks: 0,
                options: CameraOptionValues::new(),
                told: None,
            };
            ask(context, watching, false, step)
        }
        CameraEvent::WatcherLeft => {
            let Some(watching) = watching_mut(&mut context.watch) else {
                return context;
            };
            if watching.watchers > 1 {
                watching.watchers -= 1;
                return context;
            }
            context.watch = Watch::Unwatched;
            context
        }
        CameraEvent::RestEnded { at } => {
            let Watch::Resting { since, .. } = &context.watch else {
                return context;
            };
            if since + rest_of(&context.drive) > at {
                return context;
            }
            let Watch::Resting { watching, .. } =
                std::mem::replace(&mut context.watch, Watch::Unwatched)
            else {
                return context;
            };
            ask(context, watching, false, step)
        }
        // The answer to the ask in hand, and only that one: the state it makes is told if it is news, and the hold is
        // brought up to the answer's time first, so a hold that has just ended is not told as standing.
        CameraEvent::Answered {
            seq,
            position,
            options,
            at,
        } => {
            if !matches!(&context.watch, Watch::Asking { seq: asking, .. } if *asking == seq) {
                return context;
            }
            let Watch::Asking {
                mut watching,
                stale,
                ..
            } = std::mem::replace(&mut context.watch, Watch::Unwatched)
            else {
                return context;
            };
            context.hold = standing(&context.hold, at);
            if let Some(options) = options {
                watching.options = options;
            }
            let state = state_of(position, watching.options.clone(), &context.hold, at);
            if news(&state, watching.told.as_ref()) {
                watching.told = Some(state);
            }
            retold(asked(context, watching, stale, at, step))
        }
        CameraEvent::Unanswered { seq, at } => {
            // A camera that doesn't answer has no state to tell: it is asked again, and probes say it is unreachable.
            if !matches!(&context.watch, Watch::Asking { seq: asking, .. } if *asking == seq) {
                return context;
            }
            let Watch::Asking {
                watching, stale, ..
            } = std::mem::replace(&mut context.watch, Watch::Unwatched)
            else {
                return context;
            };
            asked(context, watching, stale, at, step)
        }
        CameraEvent::CapabilitiesWanted => {
            if !context.controlled() || context.capabilities != Capabilities::Unknown {
                return context;
            }
            step.effects.push(Effect::AskCapabilities);
            context.capabilities = Capabilities::Asking;
            context
        }
        CameraEvent::CapabilitiesAnswered { capabilities } => {
            if context.capabilities == Capabilities::Asking {
                context.capabilities = Capabilities::Known(capabilities);
            }
            context
        }
        CameraEvent::CapabilitiesUnanswered { error } => {
            if context.capabilities != Capabilities::Asking {
                return context;
            }
            step.effects.push(Effect::Warn(format!(
                "Camera {id} did not say what it can do: {error}"
            )));
            context.capabilities = Capabilities::Unknown;
            context
        }
        CameraEvent::Released { at } => {
            if !context.controlled() {
                return context;
            }
            if context.capabilities == Capabilities::Asking {
                context.capabilities = Capabilities::Unknown;
            }
            context.hold = Hold::Free;
            context.watch = Watch::Unwatched;
            let drive = std::mem::replace(&mut context.drive, Drive::Idle);
            let until = at + ms(RELEASE_STOPS);
            match drive {
                Drive::Idle => context.life = Life::Released { moving: Vec::new() },
                // A stop already on its way is the one it is let go with; otherwise one is sent now.
                Drive::Stopping { seq, axes } => {
                    context.life = Life::Releasing {
                        seq,
                        axes,
                        tries: 1,
                        retry_at: None,
                        until,
                    };
                }
                Drive::Driving { axes, .. } => {
                    let seq = context.seq + 1;
                    step.effects.push(Effect::Halt {
                        seq,
                        axes: axes.clone(),
                    });
                    context.seq = seq;
                    context.life = Life::Releasing {
                        seq,
                        axes,
                        tries: 1,
                        retry_at: None,
                        until,
                    };
                }
            }
            context
        }
        CameraEvent::RetryDue { at } => {
            let Life::Releasing {
                axes,
                tries,
                retry_at: Some(retry_at),
                until,
                ..
            } = &context.life
            else {
                return context;
            };
            if *retry_at > at {
                return context;
            }
            let seq = context.seq + 1;
            let (axes, tries, until) = (axes.clone(), *tries, *until);
            step.effects.push(Effect::Halt {
                seq,
                axes: axes.clone(),
            });
            context.seq = seq;
            context.life = Life::Releasing {
                seq,
                axes,
                tries: tries + 1,
                retry_at: None,
                until,
            };
            context
        }
        CameraEvent::Abandoned => {
            if let Life::Releasing { axes, .. } = &context.life {
                context.life = Life::Released {
                    moving: axes.clone(),
                };
            }
            context
        }
        CameraEvent::Adopted { axes, at } => {
            // Stopped at once, as a drive whose deadline has come: by this registration's driver, which may reach it
            // where the last one didn't. Anything it is told meanwhile replaces it, as it would a drive.
            if !context.controlled() || context.drive != Drive::Idle {
                return context;
            }
            context.drive = Drive::Driving {
                since: context.seq,
                deadline: at,
                latest: axes.clone(),
                axes,
            };
            context
        }
        CameraEvent::Disposed => {
            if context.capabilities == Capabilities::Asking {
                context.capabilities = Capabilities::Unknown;
            }
            let moving = union(&axes_of(&context.drive), &left_of(&context.life));
            context.life = Life::Released { moving };
            context.hold = Hold::Free;
            context.drive = Drive::Idle;
            context.watch = Watch::Unwatched;
            context
        }
    }
}
