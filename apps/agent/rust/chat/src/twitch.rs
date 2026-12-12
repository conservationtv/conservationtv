//! Reading a Twitch channel's chat, without an account: Twitch's chat is IRC over a WebSocket, and anyone may read a
//! public channel's as `justinfan<digits>`, with no token. So the agent holds no Twitch credential to listen; what is
//! said back in chat is said by the studio API, which holds the channel's tokens. With the `tags` capability each
//! message says who sent it and what they are in the channel (its badges), which is who a command's audience is told by.
//!
//! The connection is one state machine ([`Twitch`]). Everything that changes it is a [`TwitchEvent`], and each says when
//! it happened: the machine never reads the clock. Making a socket, sending a line on it and closing it are effects a
//! change asks for; the socket's own events come back as events, each naming the socket by its number (`seq`), so one
//! from a socket that has been replaced is told from the live one's and dropped. The wait before connecting again is
//! state too, and its timer is read off it ([`Twitch::alarm`]). Exactly one socket is ever live: the one the state
//! holds. Every other it made has closed, or it closes it as soon as it hears of it.
//!
//! ```text
//!             listen                socket made                       opened
//!     idle ───────────▶ dialling(seq) ───────────▶ connecting(seq) ─────────────▶ open(seq, joined)
//!                         ▲    ▲    │                    │                           │   │
//!                         │    │    │ it couldn't        │ closed, or failed         │   │ RECONNECT: this socket
//!                         │    │    │ be made            │                           │   │ closed, and another
//!                         │    │    ▼                    ▼       closed, or failed   │   │ dialled at once
//!                         │    │  waiting(retries, until) ◀──────────────────────────┘   │
//!                         │    │    │                                                    │
//!                         │    └────┘ the wait ends                                      │
//!                         └──────────────────────────────────────────────────────────────┘
//!
//!     stop, from any but closed: idle, with the live socket closed            close, from any: closed, for good
//! ```
//!
//! A drop waits before connecting again: [`RECONNECT_MIN_MS`] after a connection that had opened, and twice as long
//! each time in a row it doesn't open again, up to [`RECONNECT_MAX_MS`]. Being told which channels to listen to doesn't
//! cut the wait short, since a change of channels says nothing about whether Twitch can be reached.
//!
//! Which channels to listen to (`wanted`) is kept apart from which the open socket has joined (`joined`): a socket
//! joins all that are wanted when it opens, and each change while it is open joins those that are new and leaves those
//! dropped, so the two are the same whenever it is open. Twitch's `PING`s are answered, and it asks for a reconnect
//! itself now and then (`RECONNECT`). What it sends comes in frames of whole lines; one that ends mid-line keeps the
//! rest for the next frame.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use conservationtv_schema::chat::ChatAudience;
use futures_util::{SinkExt as _, StreamExt as _};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::now_ms;

const TWITCH_CHAT_URL: &str = "wss://irc-ws.chat.twitch.tv:443";
/// How long to wait before connecting again after a connection that had opened drops.
pub const RECONNECT_MIN_MS: i64 = 1_000;
/// The longest wait, however many tries in a row haven't opened.
pub const RECONNECT_MAX_MS: i64 = 60_000;
/// The most of a line kept waiting for the rest of it: far beyond any line Twitch sends.
const MAX_PARTIAL_LENGTH: usize = 16_384;
/// How long a socket being closed has to say goodbye before it is dropped.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

/// One message in a channel's chat.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMessage {
    /// The channel's login, without its `#`.
    pub channel: String,
    /// The message's ID on Twitch, to answer it.
    pub id: String,
    pub text: String,
    pub user: ChatUser,
}

/// Who sent a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatUser {
    pub id: String,
    pub name: String,
    /// What they are in the channel, as its badges say: the studio API's chat audiences, but `everyone`.
    pub roles: Vec<ChatAudience>,
}

/// An IRC message's tags: `@key=value;key=value`, each value unescaped enough for what is read here.
fn tags_of(raw: &str) -> HashMap<&str, String> {
    raw.split(';')
        .filter_map(|pair| {
            let equals = pair.find('=')?;
            (equals > 0).then(|| (&pair[..equals], pair[equals + 1..].replace("\\s", " ")))
        })
        .collect()
}

/// The badges each role is told by.
const ROLE_BADGES: [(ChatAudience, &[&str]); 4] = [
    (ChatAudience::Broadcaster, &["broadcaster"]),
    (ChatAudience::Moderator, &["moderator"]),
    (ChatAudience::Vip, &["vip"]),
    (ChatAudience::Subscriber, &["subscriber", "founder"]),
];

/// What the sender is in the channel, from their badges (`broadcaster/1,subscriber/12`).
fn roles_of(tags: &HashMap<&str, String>) -> Vec<ChatAudience> {
    let badges: HashSet<&str> = tags
        .get("badges")
        .map(String::as_str)
        .unwrap_or("")
        .split(',')
        .map(|badge| badge.split('/').next().unwrap_or(""))
        .collect();
    ROLE_BADGES
        .iter()
        .filter(|(_, named)| named.iter().any(|badge| badges.contains(badge)))
        .map(|(role, _)| *role)
        .collect()
}

/// A run of word characters (`\w`: ASCII letters, digits and `_`) at the start of `text`, and what follows it.
fn word_of(text: &str) -> Option<(&str, &str)> {
    let end = text
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(text.len());
    (end > 0).then(|| text.split_at(end))
}

/// A run of non-whitespace at the start of `text`, and what follows it.
fn token_of(text: &str) -> Option<(&str, &str)> {
    let end = text.find(char::is_whitespace).unwrap_or(text.len());
    (end > 0).then(|| text.split_at(end))
}

/// A chat message, from one line of IRC (`@tags :login!user@host PRIVMSG #channel :text`); `None` for any other line.
pub fn parse_chat_message(line: &str) -> Option<ChatMessage> {
    let (raw_tags, rest) = token_of(line.strip_prefix('@')?)?;
    let rest = rest.strip_prefix(" :")?;
    let (login, rest) = word_of(rest)?;
    let (_user, rest) = token_of(rest.strip_prefix('!')?)?;
    let rest = rest.strip_prefix(" PRIVMSG #")?;
    let (channel, rest) = word_of(rest)?;
    let text = rest.strip_prefix(" :")?;
    // The text is the rest of one line.
    if text.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let tags = tags_of(raw_tags);
    let id = tags.get("id")?.clone();
    let user_id = tags.get("user-id")?.clone();
    let name = match tags.get("display-name") {
        Some(name) if !name.is_empty() => name.clone(),
        _ => login.to_owned(),
    };
    let roles = roles_of(&tags);
    Some(ChatMessage {
        channel: channel.to_owned(),
        id,
        text: text.to_owned(),
        user: ChatUser {
            id: user_id,
            name,
            roles,
        },
    })
}

/// What the connection asks of a socket.
#[derive(Debug)]
enum SocketCommand {
    /// Send these lines, as they are.
    Send(Vec<String>),
    /// Close it.
    Close,
}

/// A socket the connection made: its task, reached by what it is asked to do.
#[derive(Debug, Clone)]
pub(crate) struct Socket {
    commands: mpsc::UnboundedSender<SocketCommand>,
}

impl Socket {
    /// Send these lines on the socket: one it fails to take is dropped by its own close.
    fn send(&self, lines: Vec<String>) {
        if lines.is_empty() {
            return;
        }
        if self.commands.send(SocketCommand::Send(lines)).is_err() {
            tracing::warn!("A line to Twitch chat could not be sent: the connection is gone");
        }
    }

    fn close(&self) {
        // A socket whose task has ended is closed already.
        let _ = self.commands.send(SocketCommand::Close);
    }
}

/// Where the connection to Twitch's chat is.
#[derive(Debug)]
enum Connection {
    Idle,
    Dialling {
        /// The socket being made.
        seq: u64,
        /// How many connections in a row have failed to open before this one.
        retries: u32,
    },
    Connecting {
        seq: u64,
        retries: u32,
        socket: Socket,
    },
    Open {
        seq: u64,
        socket: Socket,
        /// The channels this socket has joined, by login.
        joined: Vec<String>,
        /// The end of the last frame, when it stopped mid-line.
        partial: String,
    },
    Waiting {
        retries: u32,
        /// Epoch milliseconds: when it connects again.
        until: i64,
    },
    Closed,
}

impl Connection {
    /// The live socket, if there is one.
    fn socket(&self) -> Option<&Socket> {
        match self {
            Self::Connecting { socket, .. } | Self::Open { socket, .. } => Some(socket),
            _ => None,
        }
    }

    /// Whether this event's socket is the one the connection is on.
    fn current(&self, event: u64) -> bool {
        match self {
            Self::Dialling { seq, .. } | Self::Connecting { seq, .. } | Self::Open { seq, .. } => {
                *seq == event
            }
            _ => false,
        }
    }
}

/// What changes the connection. `at` is epoch milliseconds.
#[derive(Debug)]
pub(crate) enum TwitchEvent {
    /// Listen to these channels, by login, from now on: connecting first, if the connection is idle.
    Listened { channels: Vec<String> },
    /// Listen to nothing: the live socket is closed, any wait called off, and the connection is idle.
    Stopped,
    /// Listen to nothing, for good.
    Closed,
    /// The socket being dialled was made.
    Dialled { seq: u64, socket: Socket },
    /// A socket opened, with the digits to read chat as: anyone may, as `justinfan` and some digits, with no password.
    Opened { seq: u64, digits: u32 },
    /// A socket brought a frame of what Twitch said.
    Received { seq: u64, data: String, at: i64 },
    /// A socket closed, or couldn't be made.
    Dropped { seq: u64, at: i64 },
    /// A socket failed: closed here, if it is the live one, and dropped.
    Failed { seq: u64, at: i64 },
    /// The wait before connecting again came to its end.
    RetryDue { at: i64 },
}

/// A chat message, heard on the live socket, and when.
#[derive(Debug)]
pub(crate) struct Heard {
    pub message: ChatMessage,
    pub at: i64,
}

/// How a socket's events reach the connection.
pub(crate) type Post = Arc<dyn Fn(TwitchEvent) + Send + Sync>;

/// How long to wait before connecting again, after this many connections in a row that didn't open.
pub fn backoff_of(retries: u32) -> i64 {
    RECONNECT_MIN_MS
        .saturating_mul(2i64.saturating_pow(retries))
        .min(RECONNECT_MAX_MS)
}

/// The channels as Twitch names them: lower case, each once.
fn logins_of(channels: &[String]) -> Vec<String> {
    let mut logins: Vec<String> = Vec::new();
    for channel in channels {
        let lower = channel.to_lowercase();
        if !logins.contains(&lower) {
            logins.push(lower);
        }
    }
    logins
}

/// An IRC line naming these channels: `JOIN #a,#b`.
fn channel_line(verb: &str, channels: &[String]) -> String {
    let named: Vec<String> = channels
        .iter()
        .map(|channel| format!("#{channel}"))
        .collect();
    format!("{verb} {}", named.join(","))
}

/// Whether a line is Twitch asking for a reconnect: `:tmi.twitch.tv RECONNECT`.
fn is_reconnect(line: &str) -> bool {
    line.strip_prefix(':')
        .and_then(token_of)
        .is_some_and(|(_, rest)| rest.starts_with(" RECONNECT"))
}

/// The connection to Twitch's chat: listens to channels, telling each message heard on the live socket.
pub(crate) struct Twitch {
    /// The channels to listen to, by login, lower case.
    wanted: Vec<String>,
    /// The last number given to a socket.
    seq: u64,
    connection: Connection,
    post: Post,
}

impl Twitch {
    pub fn new(post: Post) -> Self {
        Self {
            wanted: Vec::new(),
            seq: 0,
            connection: Connection::Idle,
            post,
        }
    }

    /// Whether the connection to Twitch is open.
    pub fn connected(&self) -> bool {
        matches!(self.connection, Connection::Open { .. })
    }

    /// When the machine is to be woken (epoch milliseconds): the end of the wait, `RetryDue`.
    pub fn alarm(&self) -> Option<i64> {
        match self.connection {
            Connection::Waiting { until, .. } => Some(until),
            _ => None,
        }
    }

    /// Make a new socket, the next by number, which reports back as `Dialled`, then `Opened`, or `Dropped` if it
    /// can't be made.
    fn dial(&mut self, retries: u32) {
        let seq = self.seq + 1;
        self.seq = seq;
        self.connection = Connection::Dialling { seq, retries };
        let (commands, received) = mpsc::unbounded_channel();
        let post = self.post.clone();
        post(TwitchEvent::Dialled {
            seq,
            socket: Socket { commands },
        });
        tokio::spawn(run_socket(seq, received, post));
    }

    /// The connection after its socket went: waiting to connect again, the wait growing while none opens.
    fn dropped(&mut self, at: i64) {
        let retries = match self.connection {
            Connection::Dialling { retries, .. } | Connection::Connecting { retries, .. } => {
                retries
            }
            _ => 0,
        };
        self.connection = Connection::Waiting {
            retries,
            until: at + backoff_of(retries),
        };
    }

    /// Take an event: the chat messages it brought, if any.
    pub fn handle(&mut self, event: TwitchEvent) -> Vec<Heard> {
        let mut heard = Vec::new();
        match event {
            TwitchEvent::Listened { channels } => {
                if matches!(self.connection, Connection::Closed) {
                    return heard;
                }
                let wanted = logins_of(&channels);
                self.wanted = wanted.clone();
                if matches!(self.connection, Connection::Idle) {
                    self.dial(0);
                } else if let Connection::Open { socket, joined, .. } = &mut self.connection {
                    // Open: join those that are new, and leave those dropped, so what is joined is what is wanted.
                    let leaving: Vec<String> = joined
                        .iter()
                        .filter(|channel| !wanted.contains(channel))
                        .cloned()
                        .collect();
                    let joining: Vec<String> = wanted
                        .iter()
                        .filter(|channel| !joined.contains(channel))
                        .cloned()
                        .collect();
                    let mut lines = Vec::new();
                    if !leaving.is_empty() {
                        lines.push(channel_line("PART", &leaving));
                    }
                    if !joining.is_empty() {
                        lines.push(channel_line("JOIN", &joining));
                    }
                    socket.send(lines);
                    *joined = wanted;
                }
            }
            TwitchEvent::Stopped => {
                if matches!(self.connection, Connection::Closed) {
                    return heard;
                }
                if let Some(socket) = self.connection.socket() {
                    socket.close();
                }
                self.wanted.clear();
                self.connection = Connection::Idle;
            }
            TwitchEvent::Closed => {
                if let Some(socket) = self.connection.socket() {
                    socket.close();
                }
                self.wanted.clear();
                self.connection = Connection::Closed;
            }
            TwitchEvent::Dialled { seq, socket } => match self.connection {
                Connection::Dialling {
                    seq: dialling,
                    retries,
                } if dialling == seq => {
                    self.connection = Connection::Connecting {
                        seq,
                        retries,
                        socket,
                    };
                }
                // A socket that is no longer wanted, made after the connection moved on, is closed at once.
                _ => socket.close(),
            },
            TwitchEvent::Opened { seq, digits } => {
                let Connection::Connecting {
                    seq: connecting,
                    socket,
                    ..
                } = &self.connection
                else {
                    return heard;
                };
                if *connecting != seq {
                    return heard;
                }
                let socket = socket.clone();
                let mut lines = vec!["CAP REQ :twitch.tv/tags twitch.tv/commands".to_owned()];
                lines.push(format!("NICK justinfan{digits}"));
                if !self.wanted.is_empty() {
                    lines.push(channel_line("JOIN", &self.wanted));
                }
                socket.send(lines);
                self.connection = Connection::Open {
                    seq,
                    socket,
                    joined: self.wanted.clone(),
                    partial: String::new(),
                };
            }
            TwitchEvent::Received { seq, data, at } => {
                let Connection::Open {
                    seq: open,
                    socket,
                    partial,
                    ..
                } = &mut self.connection
                else {
                    return heard;
                };
                if *open != seq {
                    return heard;
                }
                let socket = socket.clone();
                let text = format!("{partial}{data}");
                let mut lines: Vec<&str> = text.split("\r\n").collect();
                // What follows the last line's end is the start of a line still to come.
                let rest = lines.pop().unwrap_or("");
                *partial = if rest.len() > MAX_PARTIAL_LENGTH {
                    String::new()
                } else {
                    rest.to_owned()
                };
                let mut pongs = Vec::new();
                for line in lines {
                    // Each line is one of the three: anything else Twitch says (joins, notices) is of no use here.
                    if let Some(rest) = line.strip_prefix("PING") {
                        pongs.push(format!("PONG{rest}"));
                    } else if is_reconnect(line) {
                        // Twitch is about to close this socket: a new one is made now, and the rest of this one is
                        // not heard.
                        socket.send(pongs);
                        socket.close();
                        self.dial(0);
                        return heard;
                    } else if let Some(message) = parse_chat_message(line) {
                        heard.push(Heard { message, at });
                    }
                }
                socket.send(pongs);
            }
            TwitchEvent::Dropped { seq, at } => {
                if self.connection.current(seq) {
                    self.dropped(at);
                }
            }
            TwitchEvent::Failed { seq, at } => {
                // A failure closes the socket too; it is closed here all the same, so it can't linger alongside the
                // next.
                if !self.connection.current(seq) {
                    return heard;
                }
                tracing::warn!("The connection to Twitch chat failed");
                if let Some(socket) = self.connection.socket() {
                    socket.close();
                }
                self.dropped(at);
            }
            TwitchEvent::RetryDue { at } => {
                if let Connection::Waiting { retries, until } = self.connection
                    && until <= at
                {
                    self.dial(retries + 1);
                }
            }
        }
        heard
    }
}

/// A socket to Twitch's chat, for as long as it lasts: it opens, tells what Twitch says, sends what it is asked to, and
/// says when it closed or failed. Asked to close, or forgotten, it closes and says nothing more.
async fn run_socket(seq: u64, mut commands: mpsc::UnboundedReceiver<SocketCommand>, post: Post) {
    let connecting = tokio_tungstenite::connect_async(TWITCH_CHAT_URL);
    let made = tokio::select! {
        made = connecting => made,
        () = closed_before_open(&mut commands) => return,
    };
    let socket = match made {
        Ok((socket, _response)) => socket,
        Err(error) => {
            tracing::warn!(%error, "The connection to Twitch chat could not be made");
            post(TwitchEvent::Dropped { seq, at: now_ms() });
            return;
        }
    };
    post(TwitchEvent::Opened {
        seq,
        digits: rand::random_range(10_000..90_000),
    });
    let (mut sink, mut stream) = socket.split();
    loop {
        tokio::select! {
            command = commands.recv() => match command {
                Some(SocketCommand::Send(lines)) => {
                    for line in lines {
                        if let Err(error) = sink.send(Message::text(format!("{line}\r\n"))).await {
                            tracing::warn!(%error, "A line to Twitch chat could not be sent");
                            break;
                        }
                    }
                }
                Some(SocketCommand::Close) | None => {
                    if let Err(error) = tokio::time::timeout(CLOSE_TIMEOUT, sink.close()).await.unwrap_or(Ok(())) {
                        tracing::debug!(%error, "The connection to Twitch chat could not be closed cleanly");
                    }
                    return;
                }
            },
            frame = stream.next() => match frame {
                Some(Ok(Message::Text(text))) => {
                    post(TwitchEvent::Received { seq, data: text.as_str().to_owned(), at: now_ms() });
                }
                Some(Ok(Message::Close(_))) | None => {
                    post(TwitchEvent::Dropped { seq, at: now_ms() });
                    return;
                }
                Some(Ok(_)) => {}
                Some(Err(error)) => {
                    tracing::debug!(%error, "The connection to Twitch chat broke");
                    post(TwitchEvent::Failed { seq, at: now_ms() });
                    return;
                }
            },
        }
    }
}

/// Resolves once the socket is asked to close, or forgotten, before it has opened. No lines are asked for before then:
/// they are sent only once it opens.
async fn closed_before_open(commands: &mut mpsc::UnboundedReceiver<SocketCommand>) {
    loop {
        match commands.recv().await {
            Some(SocketCommand::Close) | None => return,
            Some(SocketCommand::Send(_)) => {}
        }
    }
}
