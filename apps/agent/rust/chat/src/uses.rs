//! The uses of the spec's commands heard in chat, in one state machine ([`Uses`]): what each command is doing with the
//! uses it has heard, and whether the runtime listens at all. Everything that changes is a [`UsesEvent`], and each says
//! when it happened: the machine never reads the clock. Telling the studio API of a use, carrying what it planned and
//! settling it are effects a change asks for, each reporting back as an event; the waits are read off the state
//! ([`Uses::alarms`]).
//!
//! ```text
//!   life     whether chat is listened to for the spec's commands:
//!
//!              stopped ── applied ──▶ listening(spec) ── stopped ──▶ stopped        disposed, from either, for good
//!                            ▲              │
//!                            └── applied ───┘ (a new spec)
//!
//!   each command, by its key (`key_of`). One with nothing in hand whose quiet is over is ready, and isn't kept at all:
//!
//!                                     a use, its quiet over
//!       ┌─────────────────────────────────────────────────────────────────────────┐
//!       │                                                                         ▼
//!     ready ── a use, in its quiet ──▶ spaced(use) ── its quiet ends ──────────▶ telling ── planned ──▶ carrying
//!       ▲                                 ▲                                       │  ▲                     │
//!       │                                 │                    ran, notRun, or    │  │                     │ carried, as
//!       │                                 │                    not answered       │  │ a use waited,       ▼ far as it went
//!       │                                 │                                       ▼  │ its quiet over    settling
//!       │                                 └──── a use waited, in its quiet ──── answered ◀─────────────────┘ settled,
//!       │                                                                        │  │                         or not
//!       ├──────────────────────────────── nothing waited ────────────────────────┘  │ resting, as the studio API
//!       │                                                                           ▼ last said
//!       └──────────────────────────────── its rest ends ──────────────────── resting(until)
//!
//!            `answered` is not a state: it is where a tell's answer decides what comes next (`through`), in the order
//!            drawn: rest if the studio API says it rests, else tell the use that waited, else be ready. While a tell is
//!            in flight (telling, carrying, settling), a use heard waits for it, the latest taking the place of any
//!            before; while the command rests, a use heard is dropped.
//! ```
//!
//! One tell is in flight for a command at a time, and its answer decides what happens next. `restsUntil`, as the
//! studio API last said it, is the only rest a command has here: while it rests, a use of it is dropped, never told,
//! since the studio API would only say it rests. A use heard while a tell is in flight waits for its answer: only the
//! latest one waits, each newer one taking the place of the last, so a burst of the same command costs one tell and then
//! the burst's last word. Once the answer comes, the waiting use is told, unless the command then rests, and it is
//! dropped. So a typo in flight never swallows a correct use for longer than one answer.
//!
//! The studio API spends nothing for a use that doesn't run (`unresolved`, `unavailable`, and so on), so nothing it
//! says would stop a typo said over and over from becoming a request each time. So there is a quiet after each tell:
//! the next is told no sooner than [`MIN_GAP_MS`] after it was, and a use heard before then waits in `spaced` for it,
//! the latest again taking the place of any before.
//!
//! A `planned` use has camera commands: they are carried, in order, until one isn't ([`ChatEffects::carry`]), and the
//! use is settled with what came of them, once, with nothing retried: the receipt lasts a minute, and the carry and the
//! settle each give up long before that. A settle that fails is logged, and the command rests as the plan said.
//!
//! A command's state is kept by its key, which is what it rests by. An organisation's own command rests as one, and is
//! kept by its ID. A standard command rests per camera or per show, as its `target` says, which only the studio API
//! resolves: one that acts on a camera is kept by its name and the camera its first word names, as chat writes camera
//! names (`standard:ptzload:pond`), and one that acts on the show by its name alone (`standard:swap`). The `restsUntil`
//! the studio API answers is that key's. The same camera named another way (by its alias, or its position) is another
//! key here, and only the studio API holds it to the camera's one rest.
//!
//! A new spec keeps what each command is doing, its rest and quiet too, even for a command it no longer has, in case
//! it comes back: only a use waiting on a command or channel the spec no longer has is dropped.
//!
//! Stopping (teardown) tells nothing new: the uses waiting are dropped, rests are forgotten (they would need timers),
//! and a tell in flight is seen through, so a use the studio API planned is still carried and settled, since it has
//! spent the command's turn and chat is waiting to hear of it. Each command keeps only its quiet, which needs no timer.
//! Disposing stops everything at once: what is in flight is called off (`ends`), and whatever answers afterwards is
//! dropped, a planned use left unsettled for its receipt to lapse.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context as _;
use conservationtv_agent_sdk::versions::system_spec_v3::{SystemChat, SystemChatStandardItem};
use conservationtv_schema::chat::{CarryResult, ChatAudience, in_audience};
use conservationtv_studio_sdk::versions::organisations_chat_commands_uses_create_v1 as create;
use conservationtv_studio_sdk::versions::organisations_chat_commands_uses_settle_v1 as settle;
use ctv_agent_core::{Cancel, Ctx};
use unicode_normalization::UnicodeNormalization as _;

use crate::twitch::{ChatMessage, ChatUser};
use crate::{CarriedCommand, ChatEffects, now_ms};

/// The least time between two tells of the same command.
pub const MIN_GAP_MS: i64 = 1_500;
/// How long the studio API has to answer a tell.
pub const TELL_TIMEOUT: Duration = Duration::from_secs(15);
/// How long carrying a planned use's camera commands may take, all of them: well within its receipt's minute.
pub const CARRY_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the studio API has to answer a settle.
pub const SETTLE_TIMEOUT: Duration = Duration::from_secs(10);

/// The most words after a command that are passed on, and the longest each may be, as the studio API takes them.
const MAX_WORDS: usize = 8;
const MAX_WORD_LENGTH: usize = 60;

/// What a standard command's key starts with: an own command's is its ID, which never does.
const STANDARD_KEY: &str = "standard:";

/// A camera's name as chat writes it: compatibility-decomposed, lower case, letters and digits only
/// (`@conservationtv/cameras`' `chatName`).
pub fn chat_name(name: &str) -> String {
    name.nfkd()
        .flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric())
        .collect()
}

/// A command, as its uses are kept and told: by its key, and by the word the studio API is told it was used by.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UsedCommand {
    key: String,
    /// Its name, as the studio API is told it: a standard command's own name, whichever of its words was used.
    name: String,
}

/// The key a use of a standard command is kept by: by camera, from its first word, for one that acts on a camera.
fn key_of(command: &SystemChatStandardItem, words: &[String]) -> String {
    if command.target.to_string() == "show" {
        return format!("{STANDARD_KEY}{}", command.name);
    }
    let camera = words.first().map(String::as_str).unwrap_or("");
    format!("{STANDARD_KEY}{}:{}", command.name, chat_name(camera))
}

/// The command a key is kept by, while the spec has it.
fn command_of(spec: &SystemChat, key: &str) -> Option<UsedCommand> {
    let Some(standard) = key.strip_prefix(STANDARD_KEY) else {
        let own = spec.commands.iter().find(|candidate| candidate.id == key)?;
        return Some(UsedCommand {
            key: key.to_owned(),
            name: own.name.clone(),
        });
    };
    let name = standard.split(':').next().unwrap_or("");
    let standard = spec
        .standard
        .iter()
        .find(|candidate| candidate.name == name)?;
    Some(UsedCommand {
        key: key.to_owned(),
        name: standard.name.clone(),
    })
}

/// An audience, as the spec writes it.
fn audience_of(audience: impl std::fmt::Display) -> ChatAudience {
    ChatAudience::parse(&audience.to_string()).unwrap_or(ChatAudience::Broadcaster)
}

/// A use of a command, as heard: enough to tell the studio API of it.
#[derive(Debug, Clone)]
pub(crate) struct Use {
    message_id: String,
    channel_id: String,
    user: ChatUser,
    words: Vec<String>,
}

/// The use a message makes of one of the spec's commands, in one of its channels, by someone in its audience.
fn use_of(spec: &SystemChat, message: &ChatMessage) -> Option<(UsedCommand, Use)> {
    // A command is `!` and its word, in a channel of the spec's, from someone in its audience.
    let text = message.text.strip_prefix('!')?;
    let mut split = text.split_whitespace();
    let name = split.next().unwrap_or("").to_lowercase();
    let words: Vec<String> = split
        .take(MAX_WORDS)
        .map(|word| word.chars().take(MAX_WORD_LENGTH).collect())
        .collect();
    let (key, name, audience) = listened_of(spec, &name, &words)?;
    let channel = spec
        .channels
        .iter()
        .find(|candidate| candidate.login.to_lowercase() == message.channel)?;
    if !in_audience(audience, &message.user.roles) {
        return None;
    }
    let used = Use {
        message_id: message.id.clone(),
        channel_id: channel.channel_id.clone(),
        user: message.user.clone(),
        words,
    };
    Some((UsedCommand { key, name }, used))
}

/// The spec's command a word is, with who may use it: an own command by its name, a standard one by any of its words.
fn listened_of(
    spec: &SystemChat,
    word: &str,
    words: &[String],
) -> Option<(String, String, ChatAudience)> {
    if let Some(own) = spec
        .commands
        .iter()
        .find(|candidate| candidate.name == word)
    {
        return Some((own.id.clone(), own.name.clone(), audience_of(own.audience)));
    }
    let standard = spec
        .standard
        .iter()
        .find(|candidate| candidate.words.iter().any(|named| named == word))?;
    Some((
        key_of(standard, words),
        standard.name.clone(),
        audience_of(standard.audience),
    ))
}

/// Epoch milliseconds, from the studio API's ISO 8601: `None` for none, or for what isn't a time.
fn epoch_of(iso: Option<&str>) -> Option<i64> {
    let parsed = chrono::DateTime::parse_from_rfc3339(iso?).ok()?;
    Some(parsed.timestamp_millis())
}

/// ISO 8601, as JavaScript's `toISOString` writes it.
fn iso_of(at: i64) -> String {
    let time = chrono::DateTime::from_timestamp_millis(at).unwrap_or_default();
    time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// A tell of a use to the studio API, and what came of it is reported under.
#[derive(Debug, Clone)]
struct Tell {
    /// Its number, by which its answer is told from a stale one.
    seq: u64,
    organisation_id: String,
    key: String,
    /// The command's name: told to the studio API, and logged by.
    name: String,
    /// Epoch milliseconds: when it was told.
    sent_at: i64,
}

/// A tell in flight.
#[derive(Debug, Clone)]
struct InFlight {
    tell: Tell,
    /// The latest use heard since it was told, told in turn once it is answered.
    waiting: Option<Use>,
}

/// What a command is doing with the uses heard of it.
#[derive(Debug, Clone)]
enum CommandUse {
    Ready {
        /// Epoch milliseconds: when the quiet after its last tell ends.
        quiet_until: i64,
    },
    Spaced {
        /// Epoch milliseconds: when the quiet ends, and the use is told.
        until: i64,
        heard: Use,
    },
    Telling(InFlight),
    Carrying {
        flight: InFlight,
        receipt: String,
        /// Epoch milliseconds: when the plan said the command's rest ends.
        rests_until: Option<i64>,
    },
    Settling {
        flight: InFlight,
        rests_until: Option<i64>,
    },
    Resting {
        /// Epoch milliseconds: when the studio API said its rest ends.
        until: i64,
        quiet_until: i64,
    },
}

impl CommandUse {
    /// The tell in flight, if there is one.
    fn flight_mut(&mut self) -> Option<&mut InFlight> {
        match self {
            Self::Telling(flight)
            | Self::Carrying { flight, .. }
            | Self::Settling { flight, .. } => Some(flight),
            _ => None,
        }
    }
}

/// A command ready for its next use, as of `at`: not kept at all once its quiet is over.
fn quiet_of(quiet_until: i64, at: i64) -> Option<CommandUse> {
    (quiet_until > at).then_some(CommandUse::Ready { quiet_until })
}

/// Whether chat is listened to for the spec's commands.
#[derive(Debug, Clone)]
enum Life {
    Stopped,
    Listening(Box<SystemChat>),
    Disposed,
}

/// What changes the uses. `at` is epoch milliseconds.
#[derive(Debug)]
pub(crate) enum UsesEvent {
    /// Listen for this spec's commands from now on.
    Applied { spec: Box<SystemChat>, at: i64 },
    /// Listen for none: uses waiting are dropped, those in flight seen through.
    Stopped { at: i64 },
    /// Listen for none, for good: everything in hand is dropped.
    Disposed,
    /// A message in one of the channels, which may use a command.
    Heard { message: ChatMessage, at: i64 },
    /// A command's quiet came to its end, with a use waiting for it.
    GapEnded { key: String, at: i64 },
    /// A command's rest came to its end.
    RestEnded { key: String, at: i64 },
    /// The studio API answered a tell.
    Answered {
        key: String,
        seq: u64,
        answer: Box<create::UseCreateV1Response>,
        at: i64,
    },
    /// The studio API didn't answer a tell, or not in time.
    Unanswered {
        key: String,
        seq: u64,
        error: String,
        at: i64,
    },
    /// A planned use's camera commands were carried, as far as they went.
    Carried {
        key: String,
        seq: u64,
        result: CarryResult,
    },
    /// The studio API took a planned use's settlement.
    Settled {
        key: String,
        seq: u64,
        answer: settle::UseSettleV1Response,
        at: i64,
    },
    /// The studio API didn't take a settlement, or not in time.
    Unsettled {
        key: String,
        seq: u64,
        error: String,
        at: i64,
    },
}

/// How the effects' outcomes reach the uses.
pub(crate) type Post = Arc<dyn Fn(UsesEvent) + Send + Sync>;

/// What the uses' effects reach: the studio API, the cameras, and what calls them all off.
pub(crate) struct UsesIo {
    pub ctx: Ctx,
    pub effects: Arc<dyn ChatEffects>,
    /// Cancelled when the runtime is disposed of: everything in flight is called off.
    pub ends: Cancel,
    pub post: Post,
}

/// The uses of the spec's commands.
pub(crate) struct Uses {
    life: Life,
    /// The last number given to a tell.
    seq: u64,
    /// How many uses were told to the studio API, for good.
    pub triggered: u64,
    /// ISO 8601: when a use was last told.
    pub last_triggered_at: Option<String>,
    /// Each command with something in hand, by its key: one that isn't here is ready.
    commands: HashMap<String, CommandUse>,
    io: UsesIo,
}

/// What an alarm wakes a command for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Wake {
    /// Its quiet ends, with a use waiting: `GapEnded`.
    Gap,
    /// Its rest ends: `RestEnded`.
    Rest,
}

/// Run `work`, giving up after `limit` or once `ends` is cancelled.
async fn within<T>(
    limit: Duration,
    ends: &Cancel,
    work: impl Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    tokio::select! {
        outcome = tokio::time::timeout(limit, work) => outcome.unwrap_or_else(|_| Err(anyhow::anyhow!("It took too long"))),
        () = ends.cancelled() => Err(anyhow::anyhow!("The chat runtime was disposed of")),
    }
}

/// Tell the studio API of a use (`organisations.chatCommands.uses.create`).
async fn tell_studio(
    ctx: &Ctx,
    organisation_id: &str,
    name: &str,
    heard: &Use,
) -> anyhow::Result<create::UseCreateV1Response> {
    let roles = heard.user.roles.iter().map(|role| role_of(*role)).collect();
    let user = create::UseCreateV1User {
        id: heard.user.id.as_str().try_into().context("The user's ID")?,
        name: heard
            .user
            .name
            .as_str()
            .try_into()
            .context("The user's name")?,
        roles,
    };
    let words = heard
        .words
        .iter()
        .map(|word| word.as_str().try_into().context("A word"))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let params = create::UseCreateV1Params::new(
        organisation_id.parse().context("The organisation's ID")?,
        heard.channel_id.parse().context("The channel's ID")?,
        heard
            .message_id
            .as_str()
            .try_into()
            .context("The message's ID")?,
        user,
        words,
        name.try_into().context("The command's name")?,
    );
    Ok(ctx
        .studio
        .organisations()
        .chat_commands()
        .uses()
        .create()
        .v1(params)
        .await?)
}

/// Say what came of a planned use (`organisations.chatCommands.uses.settle`).
async fn settle_studio(
    ctx: &Ctx,
    organisation_id: &str,
    receipt: &str,
    result: CarryResult,
) -> anyhow::Result<settle::UseSettleV1Response> {
    let result = match result {
        CarryResult::Carried => settle::UseSettleV1Result::Carried,
        CarryResult::Held => settle::UseSettleV1Result::Held,
        CarryResult::Unreachable => settle::UseSettleV1Result::Unreachable,
        CarryResult::Refused => settle::UseSettleV1Result::Refused,
        CarryResult::Failed => settle::UseSettleV1Result::Failed,
    };
    let params = settle::UseSettleV1Params::new(
        organisation_id.parse().context("The organisation's ID")?,
        receipt.try_into().context("The receipt")?,
        result,
    );
    Ok(ctx
        .studio
        .organisations()
        .chat_commands()
        .uses()
        .settle()
        .v1(params)
        .await?)
}

/// A role, as the studio API is told it.
fn role_of(role: ChatAudience) -> create::UseCreateV1UserRolesItem {
    match role {
        ChatAudience::Everyone => create::UseCreateV1UserRolesItem::Everyone,
        ChatAudience::Subscriber => create::UseCreateV1UserRolesItem::Subscriber,
        ChatAudience::Vip => create::UseCreateV1UserRolesItem::Vip,
        ChatAudience::Moderator => create::UseCreateV1UserRolesItem::Moderator,
        ChatAudience::Broadcaster => create::UseCreateV1UserRolesItem::Broadcaster,
    }
}

/// Carry the commands in order until one isn't: what came of them.
async fn carry_all(
    effects: &dyn ChatEffects,
    commands: Vec<CarriedCommand>,
    cancel: &Cancel,
) -> CarryResult {
    for command in commands {
        let result = effects.carry(command, cancel.clone()).await;
        if result != CarryResult::Carried {
            return result;
        }
    }
    CarryResult::Carried
}

impl Uses {
    pub fn new(io: UsesIo) -> Self {
        Self {
            life: Life::Stopped,
            seq: 0,
            triggered: 0,
            last_triggered_at: None,
            commands: HashMap::new(),
            io,
        }
    }

    /// The spec listened for, while there is one.
    pub fn spec(&self) -> Option<&SystemChat> {
        match &self.life {
            Life::Listening(spec) => Some(spec),
            _ => None,
        }
    }

    /// What each command is to be woken for, and when (epoch milliseconds), as its state says.
    pub fn alarms(&self) -> BTreeMap<(Wake, String), i64> {
        let mut alarms = BTreeMap::new();
        for (key, use_) in &self.commands {
            match use_ {
                CommandUse::Spaced { until, .. } => alarms.insert((Wake::Gap, key.clone()), *until),
                CommandUse::Resting { until, .. } => {
                    alarms.insert((Wake::Rest, key.clone()), *until)
                }
                _ => None,
            };
        }
        alarms
    }

    /// The command and the organisation a use names, while the command and its channel are both in the spec being
    /// listened for.
    fn listened_for(&self, key: &str, channel_id: &str) -> Option<(String, UsedCommand)> {
        let spec = self.spec()?;
        let command = command_of(spec, key)?;
        spec.channels
            .iter()
            .find(|candidate| candidate.channel_id == channel_id)?;
        Some((spec.organisation_id.clone(), command))
    }

    /// What the command is doing, replaced: forgotten, when it is `None`.
    fn set(&mut self, key: &str, use_: Option<CommandUse>) {
        match use_ {
            Some(use_) => self.commands.insert(key.to_owned(), use_),
            None => self.commands.remove(key),
        };
    }

    /// Tell the studio API of the use, as the next tell by number: `Answered` or `Unanswered` says how it went.
    fn tell(&mut self, organisation_id: String, command: UsedCommand, heard: Use, at: i64) {
        let seq = self.seq + 1;
        self.seq = seq;
        let UsedCommand { key, name } = command;
        let told = Tell {
            seq,
            organisation_id: organisation_id.clone(),
            key: key.clone(),
            name: name.clone(),
            sent_at: at,
        };
        let ctx = self.io.ctx.clone();
        let ends = self.io.ends.clone();
        let post = self.io.post.clone();
        let asked = heard.clone();
        let reported = key.clone();
        tokio::spawn(async move {
            let answer = within(
                TELL_TIMEOUT,
                &ends,
                tell_studio(&ctx, &organisation_id, &name, &asked),
            )
            .await;
            let at = now_ms();
            let key = reported;
            post(match answer {
                Ok(answer) => UsesEvent::Answered {
                    key,
                    seq,
                    answer: Box::new(answer),
                    at,
                },
                Err(error) => UsesEvent::Unanswered {
                    key,
                    seq,
                    error: format!("{error:#}"),
                    at,
                },
            });
        });
        self.triggered += 1;
        self.last_triggered_at = Some(iso_of(at));
        self.set(
            &key,
            Some(CommandUse::Telling(InFlight {
                tell: told,
                waiting: None,
            })),
        );
    }

    /// A use of a command with nothing in flight: told now, or once the quiet after its last tell ends.
    fn admit(
        &mut self,
        organisation_id: String,
        command: UsedCommand,
        heard: Use,
        quiet_until: i64,
        at: i64,
    ) {
        if at >= quiet_until {
            self.tell(organisation_id, command, heard, at);
        } else {
            let key = command.key;
            self.set(
                &key,
                Some(CommandUse::Spaced {
                    until: quiet_until,
                    heard,
                }),
            );
        }
    }

    /// What a command does once its tell is through, with when the studio API last said its rest ends: rest, tell the
    /// use that waited, or be ready. While nothing is listened for it keeps only its quiet, and drops what waited.
    fn through(&mut self, flight: InFlight, rests_until: Option<i64>, at: i64) {
        let InFlight {
            tell: told,
            waiting,
        } = flight;
        let key = told.key;
        let quiet_until = told.sent_at + MIN_GAP_MS;
        match self.life {
            Life::Disposed => return self.set(&key, None),
            Life::Stopped => return self.set(&key, quiet_of(quiet_until, at)),
            Life::Listening(_) => {}
        }
        if let Some(until) = rests_until
            && until > at
        {
            return self.set(&key, Some(CommandUse::Resting { until, quiet_until }));
        }
        let found = waiting
            .as_ref()
            .and_then(|heard| self.listened_for(&key, &heard.channel_id));
        match (waiting, found) {
            (Some(heard), Some((organisation_id, command))) => {
                self.admit(organisation_id, command, heard, quiet_until, at);
            }
            _ => self.set(&key, quiet_of(quiet_until, at)),
        }
    }

    /// A use of a command, as what the command is doing takes it: told now or once its quiet ends, waiting for the
    /// tell in flight (the latest use only), or dropped while the command rests.
    fn heard_of(&mut self, organisation_id: String, command: UsedCommand, heard: Use, at: i64) {
        let Some(current) = self.commands.get_mut(&command.key) else {
            return self.admit(organisation_id, command, heard, 0, at);
        };
        match current {
            CommandUse::Ready { quiet_until } => {
                let quiet_until = *quiet_until;
                self.admit(organisation_id, command, heard, quiet_until, at);
            }
            CommandUse::Spaced { heard: waiting, .. } => *waiting = heard,
            CommandUse::Telling(flight)
            | CommandUse::Carrying { flight, .. }
            | CommandUse::Settling { flight, .. } => {
                flight.waiting = Some(heard);
            }
            CommandUse::Resting { until, quiet_until } => {
                // Resting, as the studio API said: dropped, unless the rest is over and its alarm not yet come.
                if *until > at {
                    return;
                }
                let quiet_until = *quiet_until;
                self.admit(organisation_id, command, heard, quiet_until, at);
            }
        }
    }

    /// Take an event.
    pub fn handle(&mut self, event: UsesEvent) {
        match event {
            UsesEvent::Applied { spec, at } => {
                if matches!(self.life, Life::Disposed) {
                    return;
                }
                let commands = std::mem::take(&mut self.commands);
                self.commands = commands
                    .into_iter()
                    .filter_map(|(key, use_)| {
                        kept_on_apply(&key, use_, &spec, at).map(|kept| (key, kept))
                    })
                    .collect();
                self.life = Life::Listening(spec);
            }
            UsesEvent::Stopped { at } => {
                if !matches!(self.life, Life::Listening(_)) {
                    return;
                }
                let commands = std::mem::take(&mut self.commands);
                self.commands = commands
                    .into_iter()
                    .filter_map(|(key, use_)| kept_on_stop(use_, at).map(|kept| (key, kept)))
                    .collect();
                self.life = Life::Stopped;
            }
            UsesEvent::Disposed => {
                self.life = Life::Disposed;
                self.commands.clear();
            }
            UsesEvent::Heard { message, at } => {
                let Some(spec) = self.spec() else { return };
                let Some((command, heard)) = use_of(spec, &message) else {
                    return;
                };
                let organisation_id = spec.organisation_id.clone();
                self.heard_of(organisation_id, command, heard, at);
            }
            UsesEvent::GapEnded { key, at } => {
                // The use that waited out the quiet is told, if its command and channel are still listened for; a stale
                // alarm, rung before its time or after the use moved on, changes nothing.
                let Some(CommandUse::Spaced { until, heard }) = self.commands.get(&key) else {
                    return;
                };
                if *until > at {
                    return;
                }
                let heard = heard.clone();
                match self.listened_for(&key, &heard.channel_id) {
                    Some((organisation_id, command)) => {
                        self.tell(organisation_id, command, heard, at)
                    }
                    None => self.set(&key, None),
                }
            }
            UsesEvent::RestEnded { key, at } => {
                let Some(CommandUse::Resting { until, quiet_until }) = self.commands.get(&key)
                else {
                    return;
                };
                if *until > at {
                    return;
                }
                let quiet_until = *quiet_until;
                self.set(&key, quiet_of(quiet_until, at));
            }
            UsesEvent::Answered {
                key,
                seq,
                answer,
                at,
            } => self.answered(key, seq, *answer, at),
            UsesEvent::Unanswered {
                key,
                seq,
                error,
                at,
            } => {
                let Some(CommandUse::Telling(flight)) = self.commands.get(&key) else {
                    return;
                };
                if flight.tell.seq != seq {
                    return;
                }
                let flight = flight.clone();
                tracing::error!(name = %flight.tell.name, %error, "Telling the studio a chat command was used failed");
                // Nothing was heard of its rest: the quiet alone spaces the next.
                self.through(flight, None, at);
            }
            UsesEvent::Carried { key, seq, result } => self.carried(key, seq, result),
            UsesEvent::Settled {
                key,
                seq,
                answer,
                at,
            } => {
                let Some(CommandUse::Settling { flight, .. }) = self.commands.get(&key) else {
                    return;
                };
                if flight.tell.seq != seq {
                    return;
                }
                let flight = flight.clone();
                self.through(flight, epoch_of(answer.rests_until.as_deref()), at);
            }
            UsesEvent::Unsettled {
                key,
                seq,
                error,
                at,
            } => {
                let Some(CommandUse::Settling {
                    flight,
                    rests_until,
                    ..
                }) = self.commands.get(&key)
                else {
                    return;
                };
                if flight.tell.seq != seq {
                    return;
                }
                let (flight, rests_until) = (flight.clone(), *rests_until);
                tracing::error!(name = %flight.tell.name, %error, "Settling a use of a chat command failed");
                // Its turn wasn't given back, as far as is known: it rests as the plan said.
                self.through(flight, rests_until, at);
            }
        }
    }

    /// Only the answer to the tell in flight counts. One that didn't plan anything is through, resting as it says; a
    /// planned one is carried.
    fn answered(&mut self, key: String, seq: u64, answer: create::UseCreateV1Response, at: i64) {
        let Some(CommandUse::Telling(flight)) = self.commands.get(&key) else {
            return;
        };
        if flight.tell.seq != seq {
            return;
        }
        let flight = flight.clone();
        let name = &flight.tell.name;
        let (receipt, commands, rests_until) = match answer {
            create::UseCreateV1Response::Ran { rests_until, .. } => {
                tracing::debug!(%name, outcome = "ran", "A chat command was used");
                return self.through(flight, epoch_of(rests_until.as_deref()), at);
            }
            create::UseCreateV1Response::NotRun {
                reason,
                rests_until,
                ..
            } => {
                tracing::debug!(%name, outcome = %reason, "A chat command was used");
                return self.through(flight, epoch_of(rests_until.as_deref()), at);
            }
            create::UseCreateV1Response::Planned {
                receipt,
                camera_commands,
                rests_until,
            } => (receipt, camera_commands, epoch_of(rests_until.as_deref())),
        };
        let effects = self.io.effects.clone();
        let ends = self.io.ends.clone();
        let post = self.io.post.clone();
        let reported = key.clone();
        tokio::spawn(async move {
            // Given up on in time, or called off, the camera commands are abandoned: whatever reaches the camera
            // didn't answer in time.
            let cancel = ends.child_token();
            let carrying = carry_all(&*effects, commands, &cancel);
            let result = tokio::time::timeout(CARRY_TIMEOUT, carrying)
                .await
                .unwrap_or(CarryResult::Unreachable);
            cancel.cancel();
            post(UsesEvent::Carried {
                key: reported,
                seq,
                result,
            });
        });
        self.set(
            &key,
            Some(CommandUse::Carrying {
                flight,
                receipt,
                rests_until,
            }),
        );
    }

    /// What the carrying came to is told to the studio API, which says so in chat and gives the turn back if the
    /// camera didn't move: the command settles until it answers, or has had `SETTLE_TIMEOUT` to.
    fn carried(&mut self, key: String, seq: u64, result: CarryResult) {
        let Some(CommandUse::Carrying {
            flight,
            receipt,
            rests_until,
        }) = self.commands.get(&key)
        else {
            return;
        };
        if flight.tell.seq != seq {
            return;
        }
        let (flight, receipt, rests_until) = (flight.clone(), receipt.clone(), *rests_until);
        let name = flight.tell.name.clone();
        if result != CarryResult::Carried {
            tracing::warn!(%name, %result, "A chat command's camera commands weren't carried");
        }
        let ctx = self.io.ctx.clone();
        let ends = self.io.ends.clone();
        let post = self.io.post.clone();
        let organisation_id = flight.tell.organisation_id.clone();
        let reported = key.clone();
        tokio::spawn(async move {
            let answer = within(
                SETTLE_TIMEOUT,
                &ends,
                settle_studio(&ctx, &organisation_id, &receipt, result),
            )
            .await;
            let at = now_ms();
            let key = reported;
            post(match answer {
                Ok(answer) => UsesEvent::Settled {
                    key,
                    seq,
                    answer,
                    at,
                },
                Err(error) => UsesEvent::Unsettled {
                    key,
                    seq,
                    error: format!("{error:#}"),
                    at,
                },
            });
        });
        self.set(
            &key,
            Some(CommandUse::Settling {
                flight,
                rests_until,
            }),
        );
    }
}

/// What a command keeps of what it is doing when a new spec is applied: everything, rests and quiets too, even for a
/// command the spec no longer has, in case it comes back; only a use waiting on a command or channel the spec no longer
/// has is dropped, and a ready command whose quiet is over isn't kept at all.
fn kept_on_apply(
    key: &str,
    mut use_: CommandUse,
    spec: &SystemChat,
    at: i64,
) -> Option<CommandUse> {
    let heard_here = |heard: &Use| {
        command_of(spec, key).is_some()
            && spec
                .channels
                .iter()
                .any(|channel| channel.channel_id == heard.channel_id)
    };
    if let Some(flight) = use_.flight_mut() {
        if !flight.waiting.as_ref().is_some_and(heard_here) {
            flight.waiting = None;
        }
        return Some(use_);
    }
    match use_ {
        CommandUse::Spaced { until, ref heard } => {
            if heard_here(heard) {
                Some(use_)
            } else {
                quiet_of(until, at)
            }
        }
        CommandUse::Ready { quiet_until } => quiet_of(quiet_until, at),
        other => Some(other),
    }
}

/// What a command keeps of what it is doing when nothing is listened for any more: what is in flight, to see it
/// through, and its quiet, which needs no timer. Nothing waits, and nothing rests.
fn kept_on_stop(mut use_: CommandUse, at: i64) -> Option<CommandUse> {
    if let Some(flight) = use_.flight_mut() {
        flight.waiting = None;
        return Some(use_);
    }
    match use_ {
        CommandUse::Spaced { until, .. } => quiet_of(until, at),
        CommandUse::Ready { quiet_until } | CommandUse::Resting { quiet_until, .. } => {
            quiet_of(quiet_until, at)
        }
        _ => None,
    }
}
