//! One stream relayed into its input path of the program MediaMTX (`inputs/<stream>`, crate::program), by whatever
//! delivers it, for as long as one demand launcher of MediaMTX's holds the path (crate::inputs). The studio API says
//! how to read the stream (`organisations.streams.connect`), asked as the agent's device with every protocol the agent
//! can play, in its order of preference; the relay plays what it answers into the same path, so OBS's input never
//! changes, even when the delivery does:
//!
//! ```text
//!   moq          `moq export rtmp`, pushing the broadcast into the path, holding the two relays the agent sends on
//!                the stream's relays socket, with its token (moq_cli::sockets): the one it reads from, and a
//!                standby that resumes the read the moment that one goes (moq_cli::peers).
//!   rtsps rtmps  a MediaMTX of the relay's own pulling the URL, forwarding it into the path (crate::inputs::pull): a
//!   rtsp  rtmp   MediaMTX gateway, on the agent's network or the internet. Secure first; a gateway without TLS has
//!                no secure servers, which the API cannot tell before choosing, so `gateway_unavailable` asks again
//!                for the plain ones.
//!   srt          the same pull, of a hosted relay's playback URL, which carries what admits it and never expires.
//! ```
//!
//! A relay runs one process, and never starts another in its place: MediaMTX ends a path's demand launcher as soon as
//! what publishes into the path goes, and runs it again only when a reader comes to a path nothing publishes. A
//! process restarted behind its back would publish before OBS came back, OBS's reader would find the path published,
//! no launcher would run for it, and the agent would take the input for unread. So whenever the process is to go (a
//! read it can't carry on with, its relay down), the relay ends ([`Relay::new`]'s `on_ended`): crate::inputs stops it
//! and ends the launcher, MediaMTX ends OBS's reader, OBS reconnects after its reconnect delay (1 s,
//! crate::show::ctv_stream), and the next launcher's relay starts with the latest read. A process that dies, or a pull
//! whose source drops, ends the launcher the same way.
//!
//! Every read is renewed [`RENEW_BEFORE`] before it expires, or at once when the relay refuses it as expired (the
//! process says so on its status socket), and what the relay does with the new one depends on what it reads by:
//!
//! - MoQ of the same exposure and broadcast, with its token beside the URL, reads on, from the same relay or another:
//!   the relays are sent on the process's relays socket, and `moq` presents a new token in band on its live session,
//!   or moves to a relay it is sent, so nothing on air notices the renewal or the move. Only a read held alone, its
//!   token in its URL, is moved off a relay that is down.
//! - A pull of the same URL reads on: a gateway checks a token only as a reader connects.
//! - Another delivery (another exposure, protocol or URL, or a MoQ relay that reads its token from the URL's path):
//!   the relay ends at once, to be started again with the new read. That is a gap on air.
//!
//! The relay's state is one context; everything that changes it is an event, saying when it happened, reduced under
//! one lock. Asking the API and starting the process are effects, run once the lock is let go of; their outcomes come
//! back as events numbered by the ask (`asks`) or the run (`runs`) they are about, so a stale one is dropped. Its one
//! timer is read off its state ([`alarm_of`]).
//!
//! ```text
//!   ask      idle ─ started ─▶ asking(seq) ─ answered ─▶ holding(until) ─ until passes, or expired ─▶ asking
//!                 │              │                                                                    ▲
//!                 │              └─ unanswered ─▶ waiting(until) ─────────────────────────────────────┘
//!                 └─ started with a read still good ─▶ holding(until)
//!
//!   run      idle ─ the first read ─▶ starting(seq) ─ ran ─▶ running(seq)
//!
//!   ended    once running, an answer it can't carry on with ends it; one it can is sent on its relays socket, as is a
//!            read held alone moved off a relay that is down
//!
//!   ended, or stopped, from any: ask stopped; the shell stops the process
//! ```
//!
//! A start that fails (no read, or nothing published in time) is the relay's failure ([`Relay::start`]): the relay is
//! let go of, and its launcher left to MediaMTX. Two fall back instead:
//!
//! - A read of `moq transcode`'s broadcast that does not publish within [`TRANSCODE_READY`], or exits before it does:
//!   the same read starts again on the publisher's broadcast the transcoder reads (`source_broadcast`), saying so.
//! - A read paced from capture whose frames keep missing the programme's deadline once it has joined ([`LateDrops`]):
//!   it ends, saying so, for the next relay to start it paced from its arrival ([`ARRIVAL_PACING`]).

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::Duration;

use conservationtv_schema::protocols::{AGENT_PLAYS, AGENT_PULLS, Protocol, without_secured};
use conservationtv_studio_sdk::Client;
use conservationtv_studio_sdk::versions::organisations_streams_connect_v1::{
    StreamConnectV1Params, StreamConnectV1ProtocolsItem, StreamConnection,
    StreamConnectionVariant0TokenIn,
};
use ctv_agent_core::binaries::manifests::{
    DelayFrom, MOQ_EXPORT_LATE, MOQ_EXPORT_UNCLOCKED, MoqCliSockets, MoqExportPacing,
    moq_export_args, moq_sockets_env, source_broadcast,
};
use ctv_agent_core::converge::Cancel;
use ctv_agent_core::process::{AttachedProcess, ProcessDefinition, ProcessState, Redact, Run};
use ctv_agent_core::relays::{Hold, RelayReach, Relayed};
use ctv_agent_core::studio::{MoqDial, RENEW_BEFORE, relay_dial, with_token};
use parking_lot::Mutex;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use super::pull::{PULL_SOURCE_VARIABLE, pull_yaml};
use crate::program::ProgramMediamtx;
use ctv_agent_core::moq_cli::{
    MoqSockets, MoqStatus, RefusalKind, RelayEntry, SocketUse, reader_peers, relay_at, status_relay,
};
use ctv_agent_core::redact::Redactor;

/// The soonest to ask again after a failure.
pub const RETRY: Duration = Duration::from_secs(60);
/// How long a relay's process may take to publish into its path once started.
const READY_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a pull may take to publish before its read is asked for again and it is started afresh with the answer:
/// a gateway whose agent died is served by another within seconds, at another address or with another's tokens, and
/// MediaMTX only ever retries the URL it started with. Doubled each time it happens again without MediaMTX saying its
/// source failed, so a source that is only slow is given long enough in the end.
const PULL_UNREADY: Duration = Duration::from_secs(4);
/// How long after the API refuses a read, with nothing running yet, it is asked again: five times, then five times as
/// long between.
const ASK_AGAIN: Duration = Duration::from_secs(2);
/// How long MediaMTX may take to let go of a stopped process's push.
const VACATE: Duration = Duration::from_secs(2);

/// How every MoQ input of the programme is paced into its path: the same distance behind its capture, so pictures and
/// sound from different cameras line up in OBS whatever their paths' latencies. This is the programme's glass-to-OBS
/// latency, and must exceed the slowest input's real latency: a frame whose capture is further behind than this is
/// dropped as late. A broadcast that advertises no clock is counted from its arrival instead, by `moq` itself, which
/// warns (and the relay says, once, that the input is not aligned). A pulled input is not paced at all.
pub const PROGRAMME_DELAY: &str = "800ms";

fn programme_pacing() -> MoqExportPacing {
    MoqExportPacing {
        delay: PROGRAMME_DELAY.to_owned(),
        delay_from: DelayFrom::Capture,
    }
}

/// How an input whose frames keep missing the programme's deadline is paced instead: from its arrival, by a jitter
/// buffer's worth. It runs behind the aligned inputs by its own latency.
pub const ARRIVAL_PACING: &str = "300ms";

/// How long a read of `moq transcode`'s broadcast may take to publish before its publisher's is read instead.
pub const TRANSCODE_READY: Duration = Duration::from_secs(5);

/// How long after it starts `moq` may drop frames as late, while each track joins (its first audio, say).
const LATE_GRACE_MS: i64 = 5_000;
/// How many frames dropped as late within [`LATE_WINDOW_MS`], once joined, take an input to be out of its deadline.
const LATE_DROPS: usize = 15;
const LATE_WINDOW_MS: i64 = 5_000;

/// Epoch milliseconds now.
pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Counts the frames `moq export` drops as late, from when it started: those while it joins are forgiven;
/// [`LATE_DROPS`] within [`LATE_WINDOW_MS`] after that are sustained, and said once.
pub struct LateDrops {
    started_at: i64,
    heard: VecDeque<i64>,
    said: bool,
}

impl LateDrops {
    pub fn new(started_at: i64) -> Self {
        Self {
            started_at,
            heard: VecDeque::new(),
            said: false,
        }
    }

    /// A frame dropped as late at `at` (epoch milliseconds): whether that makes the drops sustained, the first time.
    pub fn dropped(&mut self, at: i64) -> bool {
        if self.said || at < self.started_at + LATE_GRACE_MS {
            return false;
        }
        self.heard.push_back(at);
        while self
            .heard
            .front()
            .is_some_and(|first| *first <= at - LATE_WINDOW_MS)
        {
            self.heard.pop_front();
        }
        if self.heard.len() < LATE_DROPS {
            return false;
        }
        self.said = true;
        true
    }
}

/// A read of the stream by MoQ: the relay URL, the token that admits it there, and the broadcast; and the same URL at
/// each other relay that admits the token, in the order to try them when the one read from stops answering. A relay
/// that reads its token from the URL's path has it in the URL, and none beside it.
#[derive(Clone, PartialEq, Eq)]
pub struct MoqRead {
    pub url: String,
    pub token: Option<String>,
    pub broadcast: String,
    pub fallbacks: Vec<String>,
    /// Paced from its arrival, its frames having kept missing the programme's deadline.
    pub arrival: bool,
    /// Read from the publisher's broadcast `moq transcode` reads, the transcoder's not publishing.
    pub fell_back: bool,
}

impl MoqRead {
    /// The broadcast its process reads: its own, or, fallen back, the one `moq transcode` makes it from.
    fn read_broadcast(&self) -> &str {
        if self.fell_back {
            source_broadcast(&self.broadcast)
        } else {
            &self.broadcast
        }
    }

    fn pacing(&self) -> MoqExportPacing {
        if self.arrival {
            MoqExportPacing {
                delay: ARRIVAL_PACING.to_owned(),
                delay_from: DelayFrom::Arrival,
            }
        } else {
            programme_pacing()
        }
    }
}

/// How a read reads: by MoQ, or pulled by URL, the gateway's URL carrying its token as `?jwt=`.
#[derive(Clone, PartialEq, Eq)]
pub enum ReadBy {
    Moq(MoqRead),
    Pulled { protocol: Protocol, url: String },
}

/// A read of the stream, as `organisations.streams.connect` answered it: through which exposure, how, and until when
/// (epoch milliseconds; `i64::MAX`, never, when the API doesn't say). Its URL or its token admits it: neither is ever
/// logged, so it has no `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct Delivery {
    pub by: ReadBy,
    pub exposure_id: String,
    pub expires_at: i64,
}

impl Delivery {
    fn protocol(&self) -> &'static str {
        match &self.by {
            ReadBy::Moq(_) => Protocol::Moq.as_str(),
            ReadBy::Pulled { protocol, .. } => protocol.as_str(),
        }
    }

    fn moq(&self) -> Option<&MoqRead> {
        match &self.by {
            ReadBy::Moq(read) => Some(read),
            ReadBy::Pulled { .. } => None,
        }
    }

    /// A read with something to fall back to: `moq transcode`'s broadcast, not yet fallen back from.
    fn falls_back(&self) -> bool {
        self.moq().is_some_and(|read| {
            !read.fell_back && source_broadcast(&read.broadcast) != read.broadcast
        })
    }
}

/// A URL without its token.
fn without_token(url: &str) -> String {
    let Ok(mut parsed) = url::Url::parse(url) else {
        return url.to_owned();
    };
    let others: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(key, _)| key != "jwt")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if others.is_empty() {
        parsed.set_query(None);
    } else {
        parsed.query_pairs_mut().clear().extend_pairs(others);
    }
    parsed.to_string()
}

/// Whether a process reading `running` reads on as well with `latest` as what it would be started with: MoQ of the
/// same exposure and broadcast, whose relays and token are sent on its relays socket; or a pull of the same URL from
/// the same exposure by the same protocol, whose token was only checked as it connected. A MoQ read whose token is in
/// its URL reads on only from the same URL: another URL is another credential.
pub fn carries_on(running: &Delivery, latest: &Delivery) -> bool {
    if running.exposure_id != latest.exposure_id {
        return false;
    }
    match (&running.by, &latest.by) {
        (ReadBy::Moq(running), ReadBy::Moq(latest)) => {
            if running.broadcast != latest.broadcast {
                return false;
            }
            let apart = running.token.is_some() && latest.token.is_some();
            apart || running.url == latest.url
        }
        (
            ReadBy::Pulled {
                protocol: running_protocol,
                url: running_url,
            },
            ReadBy::Pulled { protocol, url },
        ) => running_protocol == protocol && without_token(running_url) == without_token(url),
        _ => false,
    }
}

fn renew_before_ms() -> i64 {
    RENEW_BEFORE.as_millis() as i64
}

/// Whether `read` may start a relay at `at`, rather than one asked for afresh: not yet due to be renewed.
pub fn still_good(read: &Delivery, at: i64) -> bool {
    read.expires_at.saturating_sub(renew_before_ms()) > at
}

/// Why a relay could not start, and whether it is because the studio API is too old to ask.
#[derive(Debug, Clone)]
pub struct RelayError {
    pub message: String,
    pub studio_too_old: bool,
    /// Whether the studio API answered, refusing: unlike an ask that never reached it, there is then nothing to read
    /// as before.
    pub refused: bool,
}

impl std::fmt::Display for RelayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl RelayError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            studio_too_old: false,
            refused: false,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Ask {
    Idle,
    Asking(u64),
    /// Holding the latest read until it is time to renew it, or waiting to ask again after a failure (epoch ms).
    Holding(i64),
    Waiting(i64),
    /// Asking nothing more: the relay stopped, ended or failed.
    Stopped,
}

#[derive(Clone)]
enum RunState {
    Idle,
    /// The process, starting or publishing into the path, and the read it was started with.
    Starting(u64, Delivery),
    Running(u64, Delivery),
}

impl RunState {
    fn active(&self) -> Option<(u64, &Delivery)> {
        match self {
            Self::Idle => None,
            Self::Starting(seq, delivery) | Self::Running(seq, delivery) => Some((*seq, delivery)),
        }
    }
}

struct Context {
    asks: u64,
    runs: u64,
    ask: Ask,
    /// The latest read: as the API answered it, moved on from a relay that is down, or the one started with.
    latest: Option<Delivery>,
    run: RunState,
    /// Whether the process ever ran: until it has, a failure is the relay's failure to start.
    ran: bool,
    /// How many times in a row a pull was started afresh for not publishing in time, and whether the read being asked
    /// for now is for the next.
    unready: u32,
    afresh: bool,
    /// How many times the API has refused a read before anything ran.
    refusals: u32,
    /// Whether the pull started afresh next had a source that failed, rather than one that was slow.
    failing: bool,
}

enum Event {
    /// Relay the stream: start with the seed, or ask how to read it.
    Started(Option<Delivery>),
    /// Relay nothing more, for good.
    Stopped,
    Answered(u64, Delivery),
    Unanswered(u64, RelayError),
    /// It is time to ask again: to renew, or after a failure.
    AskDue,
    /// The relay refused the read's token as expired: it is renewed at once.
    Expired,
    Ran(u64),
    RunFailed(u64, String),
    /// Run `seq`, a pull, has not published within its [`PULL_UNREADY`]; and whether MediaMTX said its source failed.
    Unready(u64, bool),
    /// Run `seq`'s frames keep missing the programme's deadline, now it has joined.
    Late(u64),
    /// The relay the latest read is from, at the URL, stopped answering.
    RelayLost(String),
}

enum Effect {
    Ask(u64),
    Run(u64, Delivery),
    /// The relay could not start: none of it runs.
    Failed(RelayError),
    /// What ran is to go, and the relay with it: the stream's next relay is to start with the read, if any.
    Ended(Option<Delivery>),
}

/// When the context is to be woken to ask again, if it is (epoch ms).
fn alarm_of(context: &Context) -> Option<i64> {
    match context.ask {
        Ask::Holding(until) | Ask::Waiting(until) if until < i64::MAX => Some(until),
        _ => None,
    }
}

/// How a relay ended, for whoever holds it.
pub type OnEnded = Box<dyn FnOnce(Option<Delivery>) + Send>;

/// A stream, as its read is asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayedStream {
    pub organisation_id: String,
    pub stream_id: String,
}

/// What a relay needs: the studio API, the program MediaMTX, the CLIs it runs, and a folder of its own.
#[derive(Clone)]
pub struct RelayOptions {
    pub studio: Client,
    pub program: Arc<ProgramMediamtx>,
    pub moq: PathBuf,
    pub mediamtx: PathBuf,
    /// The relay's own folder: each process's pid and log, and the pull's config.
    pub directory: PathBuf,
    /// The sockets `moq` holds its relay on and says how its session is doing on, by the stream.
    pub sockets: Arc<MoqSockets>,
    /// Where a MoQ read hears how big the stream is drawn, to send the rendition that suits.
    pub selection: String,
    /// Which relays answer: a MoQ read is from one that does.
    pub reach: RelayReach,
}

#[derive(Clone)]
enum Outcome {
    Pending,
    Ran,
    Failed(RelayError),
}

struct Inner {
    options: RelayOptions,
    stream: RelayedStream,
    path: String,
    config: PathBuf,
    moq: AttachedProcess,
    pull: AttachedProcess,
    context: Mutex<Context>,
    stopping: Cancel,
    outcome: watch::Sender<Outcome>,
    on_ended: Mutex<Option<OnEnded>>,
    /// What cuts short the wait for the run being started, when another is started in its place.
    starting: Mutex<Option<Cancel>>,
    /// Whether the pull running now has said its source failed (MediaMTX's `ERR ... source]` lines).
    pull_failing: std::sync::atomic::AtomicBool,
    alarm: Mutex<Option<(i64, JoinHandle<()>)>>,
    /// The relays held asked, as one string, and what keeps them asked.
    held: Mutex<(String, Option<Hold>)>,
    watchers: Mutex<Vec<JoinHandle<()>>>,
}

/// One stream's relay into its path of the program MediaMTX.
pub struct Relay {
    inner: Arc<Inner>,
}

impl Relay {
    /// The relay of `stream` into `path`, calling `on_ended` once if it ends of itself.
    pub fn new(
        options: RelayOptions,
        stream: RelayedStream,
        path: String,
        on_ended: OnEnded,
    ) -> Self {
        let probe =
            |program: Arc<ProgramMediamtx>, path: String| -> ctv_agent_core::process::Probe {
                // Ready once MediaMTX has the push: before it starts, nothing publishes there.
                Arc::new(move || {
                    let program = program.clone();
                    let path = path.clone();
                    Box::pin(async move { program.publishing(&path).await })
                })
            };
        let definition = |name: &str| ProcessDefinition {
            name: name.to_owned(),
            probe: probe(options.program.clone(), path.clone()),
            // MediaMTX stops gracefully only on SIGINT.
            stop: (name == "mediamtx").then(ctv_agent_core::process::interrupt),
            ready_timeout: READY_TIMEOUT,
        };
        let moq = AttachedProcess::new(options.directory.clone(), definition("moq"));
        let pull = AttachedProcess::new(options.directory.clone(), definition("mediamtx"));
        let (outcome, _) = watch::channel(Outcome::Pending);
        let inner = Arc::new(Inner {
            config: options.directory.join("pull.yml"),
            options,
            stream,
            path,
            moq,
            pull,
            context: Mutex::new(Context {
                asks: 0,
                runs: 0,
                ask: Ask::Idle,
                latest: None,
                run: RunState::Idle,
                ran: false,
                unready: 0,
                afresh: false,
                refusals: 0,
                failing: false,
            }),
            pull_failing: std::sync::atomic::AtomicBool::new(false),
            starting: Mutex::new(None),
            stopping: Cancel::new(),
            outcome,
            on_ended: Mutex::new(Some(on_ended)),
            alarm: Mutex::new(None),
            held: Mutex::new((String::new(), None)),
            watchers: Mutex::new(Vec::new()),
        });
        Inner::watch(&inner);
        Self { inner }
    }

    /// The latest read, for the stream's next relay to start with.
    pub fn latest(&self) -> Option<Delivery> {
        self.inner.context.lock().latest.clone()
    }

    /// Relay the stream, starting with `seed` if it is still good: fails if no read can be had, or nothing it starts
    /// publishes in time.
    pub async fn start(&self, seed: Option<Delivery>) -> Result<(), RelayError> {
        let mut outcome = self.inner.outcome.subscribe();
        Inner::dispatch(&self.inner, Event::Started(seed));
        loop {
            match outcome.borrow_and_update().clone() {
                Outcome::Ran => return Ok(()),
                Outcome::Failed(error) => return Err(error),
                Outcome::Pending => {}
            }
            if outcome.changed().await.is_err() {
                return Err(RelayError::new("the relay was dropped"));
            }
        }
    }

    /// Stop the process, and the path's report. Resolves once it has stopped.
    pub async fn stop(&self) {
        let inner = &self.inner;
        Inner::dispatch(inner, Event::Stopped);
        inner.stopping.cancel();
        for watcher in inner.watchers.lock().drain(..) {
            watcher.abort();
        }
        if let Some((_, alarm)) = inner.alarm.lock().take() {
            alarm.abort();
        }
        *inner.held.lock() = (String::new(), None);
        inner.options.program.remove_input(&inner.path);
        tokio::join!(inner.moq.stop(), inner.pull.stop());
        tokio::join!(inner.moq.dispose(), inner.pull.dispose());
    }
}

impl Inner {
    /// Hears what changes the relay from outside: its status socket, which relays answer, and its processes exiting.
    fn watch(this: &Arc<Self>) {
        let weak = Arc::downgrade(this);
        let streaming = this.stream.stream_id.clone();
        this.options.sockets.status(
            &this.stream.stream_id,
            Arc::new(move |status| {
                let Some(inner) = weak.upgrade() else { return };
                match status {
                    MoqStatus::Refused { kind: RefusalKind::Expired, .. } => Inner::dispatch(&inner, Event::Expired),
                    MoqStatus::Refused { kind, .. } => {
                        tracing::error!(relay = %status_relay(&status), stream = %streaming, ?kind, "a relay refused a stream");
                    }
                    _ => {}
                }
            }),
        );
        let mut watchers = Vec::new();
        let weak = Arc::downgrade(this);
        let mut reach = this.options.reach.subscribe();
        watchers.push(tokio::spawn(async move {
            while reach.changed().await.is_ok() {
                let Some(inner) = weak.upgrade() else { return };
                inner.leave_lost_relay();
                inner.follow_relays();
            }
        }));
        for process in [&this.moq, &this.pull] {
            let weak = Arc::downgrade(this);
            let mut status = process.status();
            watchers.push(tokio::spawn(async move {
                while status.changed().await.is_ok() {
                    let current = status.borrow_and_update().clone();
                    let Some(inner) = weak.upgrade() else { return };
                    inner.exited(current.state, current.last_error);
                }
            }));
        }
        *this.watchers.lock() = watchers;
    }

    /// One event, reduced under the lock; its effects run once it is let go of, and the timer and relays follow.
    fn dispatch(this: &Arc<Self>, event: Event) {
        let mut effects = Vec::new();
        {
            let mut context = this.context.lock();
            reduce(
                &mut context,
                event,
                now_ms(),
                &this.stream.stream_id,
                &mut effects,
            );
        }
        for effect in effects {
            this.effect(effect);
        }
        if this.context.lock().ran {
            this.outcome.send_if_modified(|outcome| {
                if matches!(outcome, Outcome::Pending) {
                    *outcome = Outcome::Ran;
                    return true;
                }
                false
            });
        }
        this.sync_alarm();
        this.hold_relays();
        this.follow_relays();
    }

    fn effect(self: &Arc<Self>, effect: Effect) {
        match effect {
            Effect::Ask(seq) => {
                let inner = self.clone();
                tokio::spawn(async move {
                    let answer =
                        read_delivery(&inner.options.studio, &inner.options.reach, &inner.stream)
                            .await;
                    let event = match answer {
                        Ok(delivery) => Event::Answered(seq, delivery),
                        Err(error) => Event::Unanswered(seq, error),
                    };
                    Inner::dispatch(&inner, event);
                });
            }
            Effect::Run(seq, delivery) => {
                let inner = self.clone();
                tracing::info!(
                    stream = %self.stream.stream_id,
                    exposure = %delivery.exposure_id,
                    protocol = delivery.protocol(),
                    "Stream {} is read from exposure {} by {}",
                    self.stream.stream_id,
                    delivery.exposure_id,
                    delivery.protocol()
                );
                // A pull that hasn't published by then is started afresh, with its read asked for again.
                if delivery.moq().is_none() {
                    let weak = Arc::downgrade(self);
                    let patience =
                        PULL_UNREADY * 2u32.saturating_pow(self.context.lock().unready.min(4));
                    tokio::spawn(async move {
                        tokio::time::sleep(patience).await;
                        if let Some(inner) = weak.upgrade() {
                            let failing =
                                inner.pull_failing.load(std::sync::atomic::Ordering::SeqCst);
                            Inner::dispatch(&inner, Event::Unready(seq, failing));
                        }
                    });
                }
                tokio::spawn(async move {
                    let event = match inner.run(seq, delivery).await {
                        Ok(()) => Event::Ran(seq),
                        Err(error) => Event::RunFailed(seq, format!("{error:#}")),
                    };
                    Inner::dispatch(&inner, event);
                });
            }
            Effect::Failed(error) => {
                self.outcome.send_replace(Outcome::Failed(error));
            }
            Effect::Ended(read) => {
                if let Some(on_ended) = self.on_ended.lock().take() {
                    on_ended(read);
                }
            }
        }
    }

    /// The timer, as the state wants it.
    fn sync_alarm(self: &Arc<Self>) {
        let wanted = alarm_of(&self.context.lock());
        let mut alarm = self.alarm.lock();
        if alarm.as_ref().map(|(at, _)| *at) == wanted {
            return;
        }
        if let Some((_, task)) = alarm.take() {
            task.abort();
        }
        let Some(at) = wanted else { return };
        let weak = Arc::downgrade(self);
        let wait = Duration::from_millis(at.saturating_sub(now_ms()).max(0) as u64);
        let task = tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            if let Some(inner) = weak.upgrade() {
                inner.alarm.lock().take();
                Inner::dispatch(&inner, Event::AskDue);
            }
        });
        *alarm = Some((at, task));
    }

    /// A process that exited once it had run: the relay ends, before the process runtime starts it again behind
    /// MediaMTX's back.
    fn exited(self: &Arc<Self>, state: ProcessState, last_error: Option<String>) {
        if state != ProcessState::Crashed {
            return;
        }
        let seq = match &self.context.lock().run {
            RunState::Running(seq, _) => *seq,
            _ => return,
        };
        let error = format!(
            "its process {}",
            last_error.unwrap_or_else(|| "exited".to_owned())
        );
        Inner::dispatch(self, Event::RunFailed(seq, error));
    }

    /// Keep the relays the latest read names asked for as long as it is the latest: a read lasts far longer than a
    /// relay stays asked after being chosen from.
    fn hold_relays(&self) {
        let mut relays: Vec<String> =
            match self.context.lock().latest.as_ref().and_then(Delivery::moq) {
                Some(read) => std::iter::once(&read.url)
                    .chain(&read.fallbacks)
                    .map(|url| relay_at(url))
                    .collect(),
                None => Vec::new(),
            };
        relays.sort();
        let key = relays.join(" ");
        let mut held = self.held.lock();
        if held.0 == key {
            return;
        }
        held.1 = None;
        held.1 = Some(self.options.reach.hold(relays));
        held.0 = key;
    }

    /// Sends the relays the running `moq` holds: the latest read's pair, with its token, while the process carries on
    /// with it; the pair of the read it was started with otherwise. The socket sends only a change.
    fn follow_relays(&self) {
        if self.stopping.is_cancelled() {
            return;
        }
        let entries = {
            let context = self.context.lock();
            held_relays(&context, &self.options.reach)
        };
        if let Some(entries) = entries {
            self.options
                .sockets
                .relays(&self.stream.stream_id)
                .set(&entries);
        }
    }

    /// While the relay the latest read is from is down, move the read on, to each of its others in turn, until it is
    /// on one that answers or has tried them all. Only for a read held alone (its token in its URL): a read held with
    /// a standby stays on the relay it was placed on, at cost 1, while its standby carries it.
    fn leave_lost_relay(self: &Arc<Self>) {
        let mut tried = 0;
        loop {
            let url = {
                let context = self.context.lock();
                let Some(read) = context.latest.as_ref().and_then(Delivery::moq) else {
                    return;
                };
                if read.token.is_some() || tried >= read.fallbacks.len() {
                    return;
                }
                read.url.clone()
            };
            if !self.options.reach.down(&relay_at(&url)) {
                return;
            }
            Inner::dispatch(self, Event::RelayLost(url));
            tried += 1;
        }
    }

    /// The process for `delivery`, once MediaMTX is seen to have let go of the push of the stream's relay before,
    /// since a process is refused while something else publishes into its path.
    async fn run(self: &Arc<Self>, seq: u64, delivery: Delivery) -> anyhow::Result<()> {
        let program = &self.options.program;
        program.set_input(&self.path);
        self.vacated().await;
        let target = program.path_url(&self.path);
        let (process, run) = match &delivery.by {
            ReadBy::Pulled { protocol, url } => {
                let yaml = pull_yaml(&target)?;
                tokio::fs::create_dir_all(&self.options.directory).await?;
                tokio::fs::write(&self.config, yaml).await?;
                let redactor = Redactor::new();
                redactor.set(std::slice::from_ref(url), &[]);
                let mut run = Run::new(
                    seq.to_string(),
                    self.options.mediamtx.clone(),
                    vec![self.config.to_string_lossy().into_owned()],
                );
                run.env = vec![(
                    PULL_SOURCE_VARIABLE.to_owned(),
                    protocol.mediamtx_url(url, false),
                )];
                self.pull_failing
                    .store(false, std::sync::atomic::Ordering::SeqCst);
                let weak: Weak<Self> = Arc::downgrade(self);
                let redact = redactor.as_redact();
                run.redact = Some(Arc::new(move |line: &str| {
                    if line.contains(" ERR ")
                        && line.contains("source]")
                        && let Some(inner) = weak.upgrade()
                    {
                        inner
                            .pull_failing
                            .store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    redact(line)
                }));
                (&self.pull, run)
            }
            ReadBy::Moq(read) => (&self.moq, self.moq_run(seq, read, &target)),
        };
        // The transcoder's broadcast has a short while to publish, for its publisher's to be read instead.
        let falls_back = delivery.falls_back();
        let cancel = self.stopping.child_token();
        // A run still waiting to publish gives way to this one.
        if let Some(before) = self.starting.lock().replace(cancel.clone()) {
            before.cancel();
        }
        let window = falls_back.then(|| {
            let cancel = cancel.clone();
            tokio::spawn(async move {
                tokio::time::sleep(TRANSCODE_READY).await;
                cancel.cancel();
            })
        });
        let ensured = process.ensure(run, cancel.clone()).await;
        if let Some(window) = window {
            window.abort();
        }
        match ensured {
            Ok(_) => Ok(()),
            Err(error) if falls_back && cancel.is_cancelled() && !self.stopping.is_cancelled() => {
                Err(error.context(format!(
                    "it did not publish within {} ms",
                    TRANSCODE_READY.as_millis()
                )))
            }
            Err(error) => Err(error),
        }
    }

    /// What run `seq` runs for a MoQ read. What admits the read is never on the command line: `moq` holds the relays
    /// and token sent on the stream's relays socket, which it, its status socket, its rendition selection socket and
    /// their secret are named to in its environment.
    fn moq_run(self: &Arc<Self>, seq: u64, read: &MoqRead, target: &str) -> Run {
        // Whatever the process says of what it reads, its log says nothing of what admits it.
        let redactor = Redactor::new();
        redactor.set(std::slice::from_ref(&read.url), read.token.as_slice());
        let pacing = read.pacing();
        let redact = self.noted(
            seq,
            redactor.as_redact(),
            pacing.delay_from == DelayFrom::Capture,
        );
        let sockets = &self.options.sockets;
        let stream_id = &self.stream.stream_id;
        sockets.relays(stream_id).set(&reader_peers(
            &read.url,
            read.token.as_deref(),
            &read.fallbacks,
            &self.options.reach,
        ));
        let paths = MoqCliSockets {
            relays: sockets.path_of(SocketUse::Relays, stream_id),
            status: sockets.path_of(SocketUse::Status, stream_id),
            rendition_selection: Some(self.options.selection.clone()),
        };
        let mut run = Run::new(
            seq.to_string(),
            self.options.moq.clone(),
            moq_export_args(read.read_broadcast(), target, &pacing),
        );
        run.env = vec![("NO_COLOR".to_owned(), "1".to_owned())];
        run.env.extend(moq_sockets_env(&paths, sockets.secret()));
        run.redact = Some(redact);
        run
    }

    /// `redact`, saying once per run when `moq` counts the input from its arrival after all, as its broadcast
    /// advertises no capture clock; and, paced from capture, telling the relay when run `seq`'s frames keep missing
    /// the programme's deadline once it has joined.
    fn noted(self: &Arc<Self>, seq: u64, redact: Redact, capture: bool) -> Redact {
        let weak: Weak<Self> = Arc::downgrade(self);
        let stream_id = self.stream.stream_id.clone();
        let drops = Mutex::new(LateDrops::new(now_ms()));
        let unaligned = std::sync::atomic::AtomicBool::new(false);
        Arc::new(move |line: &str| {
            if line.contains(MOQ_EXPORT_UNCLOCKED)
                && !unaligned.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                tracing::warn!(
                    stream = %stream_id,
                    "Not aligned: stream {stream_id} has no capture clock, so it is paced from its arrival"
                );
            }
            if capture
                && line.contains(MOQ_EXPORT_LATE)
                && drops.lock().dropped(now_ms())
                && let Some(inner) = weak.upgrade()
            {
                Inner::dispatch(&inner, Event::Late(seq));
            }
            redact(line)
        })
    }

    /// Until nothing publishes into the path, for at most [`VACATE`].
    async fn vacated(&self) {
        let deadline = tokio::time::Instant::now() + VACATE;
        while tokio::time::Instant::now() < deadline
            && self.options.program.publishing(&self.path).await
        {
            tokio::select! {
                () = tokio::time::sleep(Duration::from_millis(50)) => {}
                () = self.stopping.cancelled() => return,
            }
        }
    }
}

/// The relays a running `moq` holds: the latest read's pair, with its token, while the process carries on with it;
/// the pair of the read it was started with otherwise, until it goes. None while nothing reads by MoQ.
fn held_relays(context: &Context, reach: &RelayReach) -> Option<Vec<RelayEntry>> {
    let (_, running) = context.run.active()?;
    running.moq()?;
    let read = match &context.latest {
        Some(latest) if carries_on(running, latest) => latest,
        _ => running,
    };
    let read = read.moq()?;
    Some(reader_peers(
        &read.url,
        read.token.as_deref(),
        &read.fallbacks,
        reach,
    ))
}

/// The relay's reducer: the context after `event` at `at`, and the effects it wants.
fn reduce(
    context: &mut Context,
    event: Event,
    at: i64,
    stream_id: &str,
    effects: &mut Vec<Effect>,
) {
    match event {
        Event::Started(seed) => {
            if context.ask != Ask::Idle {
                return;
            }
            match seed {
                // A pull is asked for afresh even with a seed still good: whoever serves a gateway's address may have
                // changed since (another agent of its network took over), and a pull of the old address finds that
                // out only by never starting. The seed is what it starts with if the API can't be asked.
                Some(seed) if still_good(&seed, at) && seed.moq().is_none() => {
                    context.latest = Some(seed);
                    ask(context, effects);
                }
                // A seed too old to start with is still the read before the one asked for: one paced from arrival
                // stays so.
                Some(seed) if still_good(&seed, at) => {
                    holding(context, seed.clone(), at);
                    start(context, seed, effects);
                }
                seed => {
                    context.latest = seed;
                    ask(context, effects);
                }
            }
        }
        // The shell stops the process: a run starting meanwhile is aborted.
        Event::Stopped => finished(context),
        Event::Answered(seq, delivery) => {
            if context.ask != Ask::Asking(seq) {
                return;
            }
            holding(context, delivery.clone(), at);
            if matches!(context.run, RunState::Idle) {
                start(context, delivery, effects);
                return;
            }
            // A pull that didn't publish in time starts afresh with this read.
            if context.afresh && matches!(context.run, RunState::Starting(..)) {
                context.afresh = false;
                context.unready = if context.failing {
                    0
                } else {
                    context.unready + 1
                };
                tracing::warn!(
                    stream = %stream_id,
                    "Stream {stream_id}'s pull has not published, so it is started again with a read asked for afresh"
                );
                start(context, delivery, effects);
                return;
            }
            // A run still starting settles once it runs.
            settle(context, stream_id, effects);
        }
        // A first ask failing, with nothing run yet, is the relay's failure; any other is asked again later.
        Event::Unanswered(seq, error) => {
            if context.ask != Ask::Asking(seq) {
                return;
            }
            tracing::error!(stream = %stream_id, "Stream {stream_id} cannot be relayed: {error}");
            // The API out of reach, with the read from before still good: that is what it starts with.
            if matches!(context.run, RunState::Idle)
                && !error.refused
                && let Some(seed) = context.latest.clone()
                && still_good(&seed, at)
            {
                holding(context, seed.clone(), at);
                start(context, seed, effects);
                return;
            }
            // An API too old to ask never will answer: the relay's failure. Any other refusal before anything ran is
            // asked again shortly, since what serves the stream may be between agents (a gateway whose agent just
            // changed has no address for a few seconds): the reader waiting on the path is answered as soon as it has
            // one, where failing would leave it to MediaMTX's launcher, which lets the next try in only after its
            // start timeout.
            if matches!(context.run, RunState::Idle) {
                if error.studio_too_old {
                    effects.push(Effect::Failed(error));
                    finished(context);
                    return;
                }
                context.refusals += 1;
                let wait = if context.refusals <= 5 {
                    ASK_AGAIN
                } else {
                    ASK_AGAIN * 5
                };
                context.ask = Ask::Waiting(at.saturating_add(wait.as_millis() as i64));
                return;
            }
            // A pull waiting to start afresh asks again soon: its gateway may be between agents.
            let wait = if context.afresh { PULL_UNREADY } else { RETRY };
            context.ask = Ask::Waiting(at.saturating_add(wait.as_millis() as i64));
        }
        Event::AskDue => {
            let (Ask::Holding(until) | Ask::Waiting(until)) = context.ask else {
                return;
            };
            if until > at {
                return;
            }
            ask(context, effects);
        }
        // Renewing ahead of time did not reach the relay in time (a clock off, the API slow): ask now, unless asking.
        Event::Expired => {
            if matches!(context.ask, Ask::Holding(_) | Ask::Waiting(_)) {
                ask(context, effects);
            }
        }
        Event::Ran(seq) => {
            let RunState::Starting(running, delivery) = &context.run else {
                return;
            };
            if *running != seq {
                return;
            }
            context.run = RunState::Running(seq, delivery.clone());
            context.ran = true;
            context.unready = 0;
            context.afresh = false;
            settle(context, stream_id, effects);
        }
        // Failing to start is the relay's failure, unless it read the transcoder's broadcast, when the publisher's is
        // read instead; exiting once it had run, its end: the next relay asks afresh, in case the read is what failed.
        Event::RunFailed(seq, error) => {
            let Some((running, delivery)) = context.run.active() else {
                return;
            };
            if running != seq {
                return;
            }
            if !context.ran && delivery.falls_back() {
                let mut fallen = delivery.clone();
                if let ReadBy::Moq(read) = &mut fallen.by {
                    tracing::warn!(
                        stream = %stream_id,
                        "Stream {stream_id}'s made sizes ({}) did not publish ({error}): reading {} instead",
                        read.broadcast,
                        source_broadcast(&read.broadcast)
                    );
                    read.fell_back = true;
                }
                start(context, fallen, effects);
                return;
            }
            tracing::error!(stream = %stream_id, "Stream {stream_id} cannot be relayed: {error}");
            if !context.ran {
                effects.push(Effect::Failed(RelayError::new(error)));
                finished(context);
                return;
            }
            end(context, None, effects);
        }
        Event::Unready(seq, failing) => {
            let RunState::Starting(starting, delivery) = &context.run else {
                return;
            };
            if *starting != seq || delivery.moq().is_some() {
                return;
            }
            context.afresh = true;
            context.failing = failing;
            if matches!(context.ask, Ask::Holding(_) | Ask::Waiting(_)) {
                ask(context, effects);
            }
        }
        // Its frames keep missing the programme's deadline: it ends, for the next relay to start it paced from
        // arrival.
        Event::Late(seq) => {
            let RunState::Running(running, delivery) = &context.run else {
                return;
            };
            let Some(read) = delivery.moq() else { return };
            if *running != seq || read.arrival {
                return;
            }
            let carried = match &context.latest {
                Some(latest) if carries_on(delivery, latest) => latest.clone(),
                _ => delivery.clone(),
            };
            let mut next = carried;
            let ReadBy::Moq(read) = &mut next.by else {
                return;
            };
            tracing::warn!(
                stream = %stream_id,
                "Stream {stream_id} keeps missing the programme delay of {PROGRAMME_DELAY} (its latency and clock skew are past it), so it is started again paced from its arrival, out of step with the others"
            );
            // The transcoder's broadcast is tried again by the next relay, as on any fresh start.
            read.fell_back = false;
            read.arrival = true;
            end(context, Some(next), effects);
        }
        // The relay read from is down: the read moves to the next that admits its token. What runs reads on from there;
        // one held alone goes at once, for the next relay to start with it there, since the input is dark anyway.
        Event::RelayLost(url) => {
            if context.ask == Ask::Stopped {
                return;
            }
            let Some(latest) = &context.latest else {
                return;
            };
            let Some(read) = latest.moq() else { return };
            if read.url != url || read.fallbacks.is_empty() {
                return;
            }
            let mut moved = latest.clone();
            if let ReadBy::Moq(read) = &mut moved.by {
                let next = read.fallbacks.remove(0);
                read.fallbacks.push(std::mem::replace(&mut read.url, next));
            }
            tracing::warn!(stream = %stream_id, "Stream {stream_id} is read from another relay: its own is down");
            context.latest = Some(moved);
            settle(context, stream_id, effects);
        }
    }
}

fn ask(context: &mut Context, effects: &mut Vec<Effect>) {
    context.asks += 1;
    context.ask = Ask::Asking(context.asks);
    effects.push(Effect::Ask(context.asks));
}

/// The read held until it is due to be renewed, or for at least [`RETRY`]; paced from its arrival still, if the one
/// held before it was and it carries on from that one.
fn holding(context: &mut Context, mut delivery: Delivery, at: i64) {
    let until = delivery
        .expires_at
        .saturating_sub(renew_before_ms())
        .max(at.saturating_add(RETRY.as_millis() as i64));
    let arrival = context.latest.as_ref().is_some_and(|latest| {
        latest.moq().is_some_and(|read| read.arrival) && carries_on(latest, &delivery)
    });
    if arrival && let ReadBy::Moq(read) = &mut delivery.by {
        read.arrival = true;
    }
    context.latest = Some(delivery);
    context.ask = Ask::Holding(until);
}

fn start(context: &mut Context, delivery: Delivery, effects: &mut Vec<Effect>) {
    context.runs += 1;
    context.run = RunState::Starting(context.runs, delivery.clone());
    effects.push(Effect::Run(context.runs, delivery));
}

/// The relay asks nothing more, and the shell stops its process.
fn finished(context: &mut Context) {
    context.ask = Ask::Stopped;
    context.run = RunState::Idle;
}

/// What ran goes, for the stream's next relay to start with `read`.
fn end(context: &mut Context, read: Option<Delivery>, effects: &mut Vec<Effect>) {
    effects.push(Effect::Ended(read));
    finished(context);
}

/// What the running process does about the latest read: carry on (the shell sends a renewed MoQ token on its relays
/// socket); or go at once, for the next relay to start with it.
fn settle(context: &mut Context, stream_id: &str, effects: &mut Vec<Effect>) {
    let RunState::Running(_, running) = &context.run else {
        return;
    };
    let Some(latest) = &context.latest else {
        return;
    };
    if carries_on(running, latest) {
        return;
    }
    tracing::info!(stream = %stream_id, "Stream {stream_id} is started again with its new read");
    let latest = latest.clone();
    end(context, Some(latest), effects);
}

/// The server's error code, if it sent one.
fn code_of(error: &conservationtv_studio_sdk::Error) -> Option<&str> {
    use conservationtv_studio_sdk::Error;
    match error {
        Error::Validation(http)
        | Error::NotAuthorized(http)
        | Error::Forbidden(http)
        | Error::NotFound(http)
        | Error::Http(http) => http.code.as_deref(),
        _ => None,
    }
}

/// How to read the stream, as the device, by whatever delivers it: by every protocol the relay plays, falling back to
/// the plain ones when the gateway chosen has no secure server. Fails if the API refuses it, is too old to be asked,
/// or answers with a protocol the relay can't play.
async fn read_delivery(
    studio: &Client,
    reach: &RelayReach,
    stream: &RelayedStream,
) -> Result<Delivery, RelayError> {
    let answer = match connect_stream(studio, stream, &AGENT_PLAYS).await? {
        Err(error) if code_of(&error) == Some("gateway_unavailable") => {
            connect_stream(studio, stream, &without_secured(&AGENT_PLAYS)).await?
        }
        answer => answer,
    };
    match answer {
        Err(conservationtv_studio_sdk::Error::OperationVersionUnavailable { negotiated: None, .. }) => Err(RelayError {
            message: "the studio API is older than this connector: it does not serve organisations.streams.connect"
                .to_owned(),
            studio_too_old: true,
            refused: true,
        }),
        Err(error) => Err(RelayError {
            refused: code_of(&error).is_some(),
            ..RelayError::new(error.to_string())
        }),
        Ok(stream_answer) => delivery_of(stream, reach, stream_answer).map_err(|error| RelayError::new(format!("{error:#}"))),
    }
}

type Answer = Result<
    conservationtv_studio_sdk::versions::organisations_streams_connect_v1::Stream,
    conservationtv_studio_sdk::Error,
>;

async fn connect_stream(
    studio: &Client,
    stream: &RelayedStream,
    protocols: &[Protocol],
) -> Result<Answer, RelayError> {
    let organisation = uuid::Uuid::parse_str(&stream.organisation_id).map_err(|_| {
        RelayError::new(format!("{} is not an organisation", stream.organisation_id))
    })?;
    let id = uuid::Uuid::parse_str(&stream.stream_id)
        .map_err(|_| RelayError::new(format!("{} is not a stream", stream.stream_id)))?;
    let protocols: Vec<StreamConnectV1ProtocolsItem> = protocols
        .iter()
        .filter_map(|protocol| protocol.as_str().parse().ok())
        .collect();
    let params = StreamConnectV1Params::new(organisation, id, protocols);
    Ok(studio.organisations().streams().connect().v1(params).await)
}

fn expiry_ms(expires_at: Option<&str>) -> i64 {
    expires_at
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
        .map_or(i64::MAX, |at| at.timestamp_millis())
}

fn delivery_of(
    stream: &RelayedStream,
    reach: &RelayReach,
    answer: conservationtv_studio_sdk::versions::organisations_streams_connect_v1::Stream,
) -> anyhow::Result<Delivery> {
    let exposure_id = answer.exposure_id;
    match answer.connection {
        StreamConnection::Variant0 {
            broadcast,
            expires_at,
            fallbacks,
            path,
            relay,
            token,
            token_in,
            ..
        } => {
            // From the relay it was placed on, its standby beside it; a read held alone, its token in its URL, from
            // the relay that answers now. The rest to stand by on, or move to if it stops.
            let token_in_path = token_in == Some(StreamConnectionVariant0TokenIn::Path);
            let alone = token_in_path || token.is_none();
            let relayed = Relayed {
                relay: relay.clone(),
                fallbacks: fallbacks.clone(),
            };
            let chosen = if alone {
                reach.choose(&relayed)
            } else {
                relay.clone()
            };
            let dial = MoqDial {
                path,
                token,
                token_in_path,
            };
            let others = std::iter::once(relay)
                .chain(fallbacks)
                .filter(|other| *other != chosen);
            let fallbacks = others
                .map(|other| relay_dial(&other, &dial).map(|dialing| dialing.connect))
                .collect::<anyhow::Result<Vec<_>>>()?;
            let dialing = relay_dial(&chosen, &dial)?;
            let read = MoqRead {
                url: dialing.connect,
                token: dialing.token,
                broadcast,
                fallbacks,
                arrival: false,
                fell_back: false,
            };
            Ok(Delivery {
                by: ReadBy::Moq(read),
                exposure_id,
                expires_at: expiry_ms(expires_at.as_deref()),
            })
        }
        StreamConnection::Variant1 {
            expires_at,
            protocol,
            token,
            url,
        } => {
            let Some(protocol) =
                Protocol::parse(&protocol).filter(|protocol| AGENT_PULLS.contains(protocol))
            else {
                anyhow::bail!(
                    "Stream {} is delivered by {protocol}, which OBS cannot be given",
                    stream.stream_id
                );
            };
            // Not the parse error alone: it must not carry the URL, and with it the token.
            let url = with_token(&url, token.as_deref()).map_err(|_| {
                anyhow::anyhow!(
                    "Stream {} is delivered at a URL that can't be read",
                    stream.stream_id
                )
            })?;
            Ok(Delivery {
                by: ReadBy::Pulled { protocol, url },
                exposure_id,
                expires_at: expiry_ms(expires_at.as_deref()),
            })
        }
    }
}
