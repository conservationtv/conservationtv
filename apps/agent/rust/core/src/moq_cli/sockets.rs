//! The local sockets the agent hosts for the moq CLIs it runs, one per use per process, each named by a flag of the
//! CLI's own (conservationtv/moq, CONSERVATIONTV.md there):
//!
//! ```text
//!   --relays-socket               agent ─▶ CLI   the relays to hold, `[{"url","cost","token","upstream":true}]`, always
//!   (MOQ_RELAYS_SOCKET)                          the whole list: a renewed token, or a relay moved to, is a new line,
//!                                                which the CLI presents in band (moq-lite-07 AUTH) or dials, without
//!                                                restarting
//!   --rendition-selection-socket  agent ─▶ CLI   the size a show draws an OBS input at, `{"width","height"}` or `null`
//!   (MOQ_RENDITION_SELECTION_SOCKET)             for the best
//!   --status-socket               CLI ─▶ agent   how each of its relay links is doing: `connected`, `refused` (with
//!   (MOQ_STATUS_SOCKET)                          the relay's kind), `goaway`, `ended`, one line per link per change,
//!                                                with the link's `url` (none for a relay that reads its token from
//!                                                the path: its URL is its credential)
//! ```
//!
//! A client's first line is the host's secret (`MOQ_SOCKET_SECRET` in the CLI's environment), compared before anything
//! else is read or sent: a Windows named pipe can be opened by any user of the machine. Every line after it is one JSON
//! value. An agent → CLI socket sends its latest value as a client is admitted and every value after it, so a CLI that
//! reconnects has the current one at once; the CLI keeps the last value it had while it is apart.
//!
//! On macOS and Linux each socket is a Unix socket in a folder of the host's own, made only for this agent (`0700`,
//! each socket `0600`), beneath `/tmp`: macOS caps a socket's path at 104 bytes, which its per-user temporary folder
//! alone nearly uses up. On Windows each is a named pipe. A socket's path is the same for as long as the host runs,
//! whatever it carries, so a command naming it (a MediaMTX path's `runOnInit`) never changes with a renewal.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use parking_lot::Mutex;
use rand::RngCore as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// How long a client has to send the secret before it is let go.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// The longest line a socket reads: a status is a few dozen bytes, and the secret 64.
const MAX_LINE_BYTES: usize = 4_096;

/// A size, in pixels, as a rendition selection socket sends it: `null` in its place asks for the best.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenditionSize {
    pub width: u32,
    pub height: u32,
}

/// Why a relay refused the CLI's session or a token presented on it, as the CLI tells it from the relay's close code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RefusalKind {
    Expired,
    Forbidden,
    Malformed,
    Refused,
}

/// One line a CLI sends on its status socket, about one of its relay links (`url`, at the session's root).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum MoqStatus {
    Connected {
        #[serde(default)]
        url: Option<String>,
    },
    Refused {
        kind: RefusalKind,
        #[serde(default)]
        url: Option<String>,
    },
    Goaway {
        #[serde(default)]
        url: Option<String>,
    },
    Ended {
        #[serde(default)]
        url: Option<String>,
    },
}

impl MoqStatus {
    fn url(&self) -> Option<&str> {
        match self {
            Self::Connected { url }
            | Self::Refused { url, .. }
            | Self::Goaway { url }
            | Self::Ended { url } => url.as_deref(),
        }
    }

    /// Its state's name.
    pub fn state(&self) -> &'static str {
        match self {
            Self::Connected { .. } => "connected",
            Self::Refused { .. } => "refused",
            Self::Goaway { .. } => "goaway",
            Self::Ended { .. } => "ended",
        }
    }
}

/// The relay a status is about, as its origin alone (never a path, which may hold a token), or `a relay` if unsaid.
pub fn status_relay(status: &MoqStatus) -> String {
    status
        .url()
        .and_then(|url| url::Url::parse(url).ok())
        .map(|url| url.origin().ascii_serialization())
        .filter(|origin| origin != "null")
        .unwrap_or_else(|| "a relay".to_owned())
}

/// What a hosted socket is for: the flag it is named to the CLI by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SocketUse {
    Relays,
    Status,
    RenditionSelection,
}

impl SocketUse {
    fn as_str(self) -> &'static str {
        match self {
            Self::Relays => "relays",
            Self::Status => "status",
            Self::RenditionSelection => "rendition-selection",
        }
    }
}

/// Told of each status a CLI sends.
pub type OnStatus = Arc<dyn Fn(MoqStatus) + Send + Sync>;

/// What a socket does with its clients.
#[derive(Clone)]
enum Kind {
    /// Sends each the latest line, and every one after, counting those admitted.
    Push(watch::Receiver<Option<String>>, Arc<AtomicUsize>),
    /// Hears their statuses.
    Status(Arc<Mutex<OnStatus>>),
}

struct Hosted {
    use_: SocketUse,
    name: String,
    stop: CancellationToken,
    admissions: Arc<AtomicU64>,
    push: Option<PushSocket>,
    on_status: Option<Arc<Mutex<OnStatus>>>,
}

/// A socket the agent sends JSON values on: each client admitted is sent the latest at once, and every value set after
/// it. Setting the value it already has sends nothing.
#[derive(Clone)]
pub struct PushSocket {
    sender: watch::Sender<Option<String>>,
    path: String,
    readers: Arc<AtomicUsize>,
}

impl PushSocket {
    /// Where the socket is.
    pub fn path(&self) -> &str {
        &self.path
    }

    /// How many clients are admitted now.
    pub fn readers(&self) -> usize {
        self.readers.load(Ordering::SeqCst)
    }

    /// The value to send from now on, to every client and each one admitted later.
    pub fn set<T: Serialize>(&self, value: &T) {
        let Ok(line) = serde_json::to_string(value) else {
            return;
        };
        let line = format!("{line}\n");
        self.sender.send_if_modified(|current| {
            if current.as_deref() == Some(line.as_str()) {
                return false;
            }
            *current = Some(line);
            true
        });
    }
}

/// The agent's local sockets for the moq CLIs one part of it runs, each by its use and a name of its owner's (an
/// exposure, a preview, a stream): asking for one again gives the one already hosted, at the same path. Hosted until it
/// is closed, by name or with the rest.
pub struct MoqSockets {
    /// The secret every client sends first, given to each CLI as `MOQ_SOCKET_SECRET`.
    secret: String,
    /// This host's own: a folder on POSIX, a prefix of pipe names on Windows.
    own: OnceLock<PathBuf>,
    hosted: Mutex<HashMap<String, Hosted>>,
}

impl Default for MoqSockets {
    fn default() -> Self {
        Self::new()
    }
}

impl MoqSockets {
    pub fn new() -> Self {
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        Self {
            secret: hex::encode(bytes),
            own: OnceLock::new(),
            hosted: Mutex::new(HashMap::new()),
        }
    }

    /// The secret a CLI is given in its environment (`MOQ_SOCKET_SECRET`).
    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// The environment a CLI is given its secret in.
    pub fn env(&self) -> Vec<(String, String)> {
        vec![("MOQ_SOCKET_SECRET".to_owned(), self.secret.clone())]
    }

    /// Where the socket for `use_` by `name` is, hosted or not: the same for as long as the host runs.
    pub fn path_of(&self, use_: SocketUse, name: &str) -> String {
        let digest = Sha256::digest(format!("{}\0{name}", use_.as_str()).as_bytes());
        let id = &base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)[..16];
        let own = self.own();
        if cfg!(windows) {
            return format!(r"\\.\pipe\{}-{id}", own.display());
        }
        own.join(format!("{id}.sock"))
            .to_string_lossy()
            .into_owned()
    }

    /// The relays socket by `name`: the relays the CLI is to hold (`--relays-socket`).
    pub fn relays(&self, name: &str) -> PushSocket {
        self.push(SocketUse::Relays, name)
    }

    /// The rendition selection socket by `name`: the size an input is drawn at (`--rendition-selection-socket`).
    pub fn rendition_selection(&self, name: &str) -> PushSocket {
        self.push(SocketUse::RenditionSelection, name)
    }

    fn push(&self, use_: SocketUse, name: &str) -> PushSocket {
        let path = self.path_of(use_, name);
        let mut hosted = self.hosted.lock();
        if let Some(push) = hosted.get(&path).and_then(|hosted| hosted.push.clone()) {
            return push;
        }
        let (sender, receiver) = watch::channel(None);
        let push = PushSocket {
            sender,
            path: path.clone(),
            readers: Arc::new(AtomicUsize::new(0)),
        };
        let entry = self.host(
            &path,
            use_,
            name,
            Kind::Push(receiver, push.readers.clone()),
        );
        hosted.insert(
            path,
            Hosted {
                push: Some(push.clone()),
                ..entry
            },
        );
        push
    }

    /// The status socket by `name`, telling `on_status` each status from now on (`--status-socket`).
    pub fn status(&self, name: &str, on_status: OnStatus) {
        let path = self.path_of(SocketUse::Status, name);
        let mut hosted = self.hosted.lock();
        if let Some(current) = hosted
            .get(&path)
            .and_then(|hosted| hosted.on_status.clone())
        {
            *current.lock() = on_status;
            return;
        }
        let callback = Arc::new(Mutex::new(on_status));
        let entry = self.host(
            &path,
            SocketUse::Status,
            name,
            Kind::Status(callback.clone()),
        );
        hosted.insert(
            path,
            Hosted {
                on_status: Some(callback),
                ..entry
            },
        );
    }

    /// How many clients the socket for `use_` by `name` has admitted since it was hosted, those gone since included:
    /// none while it is not hosted.
    pub fn admissions(&self, use_: SocketUse, name: &str) -> u64 {
        let path = self.path_of(use_, name);
        self.hosted
            .lock()
            .get(&path)
            .map_or(0, |hosted| hosted.admissions.load(Ordering::SeqCst))
    }

    /// Stop hosting the socket for `use_` by `name`, if it is hosted.
    pub fn close(&self, use_: SocketUse, name: &str) {
        let path = self.path_of(use_, name);
        let removed = self.hosted.lock().remove(&path);
        if let Some(hosted) = removed {
            hosted.stop.cancel();
            unlink(&path);
        }
    }

    /// Stop hosting every socket but those named in `kept`, as `(use, name)`.
    pub fn keep(&self, kept: &[(SocketUse, String)]) {
        let keep: Vec<String> = kept
            .iter()
            .map(|(use_, name)| self.path_of(*use_, name))
            .collect();
        let gone: Vec<(SocketUse, String)> = self
            .hosted
            .lock()
            .iter()
            .filter(|(path, _)| !keep.contains(path))
            .map(|(_, hosted)| (hosted.use_, hosted.name.clone()))
            .collect();
        for (use_, name) in gone {
            self.close(use_, &name);
        }
    }

    /// Stop hosting every socket, and remove the host's folder.
    pub fn dispose(&self) {
        self.keep(&[]);
        if cfg!(unix)
            && let Some(own) = self.own.get()
        {
            let _ = std::fs::remove_dir_all(own);
        }
    }

    /// This host's folder (POSIX) or pipe prefix (Windows), made on first use: only the agent's user may enter it.
    fn own(&self) -> &PathBuf {
        self.own.get_or_init(|| {
            if cfg!(windows) {
                return PathBuf::from(own_name());
            }
            own_folder()
        })
    }

    /// Starts listening at `path`, answering its clients as `kind` says.
    fn host(&self, path: &str, use_: SocketUse, name: &str, kind: Kind) -> Hosted {
        let stop = CancellationToken::new();
        let admissions = Arc::new(AtomicU64::new(0));
        // Made again if a dispose removed it: the same folder, so the paths stay the same.
        if cfg!(unix)
            && let Err(error) = make_private_folder(self.own())
        {
            tracing::error!(%error, "The folder for the moq sockets could not be made");
        }
        if let Err(error) = listen(
            path,
            self.secret.clone(),
            kind,
            admissions.clone(),
            stop.clone(),
        ) {
            tracing::error!(%error, "A moq socket could not listen");
        }
        Hosted {
            use_,
            name: name.to_owned(),
            stop,
            admissions,
            push: None,
            on_status: None,
        }
    }
}

impl Drop for MoqSockets {
    fn drop(&mut self) {
        self.dispose();
    }
}

/// A name of this host's own: `ctv-` and 12 random hex digits.
fn own_name() -> String {
    let mut bytes = [0u8; 6];
    rand::rng().fill_bytes(&mut bytes);
    format!("ctv-{}", hex::encode(bytes))
}

/// A folder of this host's own beneath `/tmp`, `0700`: made afresh, as a folder already at a name drawn is someone
/// else's, so another is drawn.
fn own_folder() -> PathBuf {
    loop {
        let folder = PathBuf::from("/tmp").join(own_name());
        match std::fs::create_dir(&folder) {
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                tracing::error!(%error, "The folder for the moq sockets could not be made");
                return folder;
            }
            Ok(()) => {
                if let Err(error) = make_private_folder(&folder) {
                    tracing::error!(%error, "The folder for the moq sockets could not be made private");
                }
                return folder;
            }
        }
    }
}

fn make_private_folder(folder: &PathBuf) -> std::io::Result<()> {
    std::fs::create_dir_all(folder)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// The socket file at `path` gone (POSIX).
fn unlink(path: &str) {
    if cfg!(unix) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(unix)]
fn listen(
    path: &str,
    secret: String,
    kind: Kind,
    admissions: Arc<AtomicU64>,
    stop: CancellationToken,
) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    // A socket left behind at this path (none should be: each host has a folder of its own).
    let _ = std::fs::remove_file(path);
    let listener = std::os::unix::net::UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    let listener = tokio::net::UnixListener::from_std(listener)?;
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = stop.cancelled() => return,
                accepted = listener.accept() => match accepted {
                    Ok((stream, _)) => {
                        tokio::spawn(client(stream, secret.clone(), kind.clone(), admissions.clone(), stop.clone()));
                    }
                    Err(error) => tracing::error!(%error, "A moq socket failed"),
                },
            }
        }
    });
    Ok(())
}

#[cfg(windows)]
fn listen(
    path: &str,
    secret: String,
    kind: Kind,
    admissions: Arc<AtomicU64>,
    stop: CancellationToken,
) -> std::io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let path = path.to_owned();
    let mut server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&path)?;
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = stop.cancelled() => return,
                connected = server.connect() => {
                    if let Err(error) = connected {
                        tracing::error!(%error, "A moq socket failed");
                        continue;
                    }
                    let next = match ServerOptions::new().create(&path) {
                        Ok(next) => next,
                        Err(error) => {
                            tracing::error!(%error, "A moq socket could not take another client");
                            return;
                        }
                    };
                    let connected = std::mem::replace(&mut server, next);
                    tokio::spawn(client(connected, secret.clone(), kind.clone(), admissions.clone(), stop.clone()));
                }
            }
        }
    });
    Ok(())
}

/// A push socket's client while it is admitted: counted in its socket's readers until it goes.
struct Reading(Arc<AtomicUsize>);

impl Reading {
    fn admit(readers: Arc<AtomicUsize>) -> Self {
        readers.fetch_add(1, Ordering::SeqCst);
        Self(readers)
    }
}

impl Drop for Reading {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Reads lines from a client, until it sends one longer than [`MAX_LINE_BYTES`], which ends it.
struct Lines<R> {
    reader: R,
    buffered: Vec<u8>,
}

impl<R: AsyncRead + Unpin> Lines<R> {
    async fn next(&mut self) -> Option<String> {
        loop {
            if let Some(end) = self.buffered.iter().position(|byte| *byte == b'\n') {
                let mut line: Vec<u8> = self.buffered.drain(..=end).collect();
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                return Some(String::from_utf8_lossy(&line).into_owned());
            }
            if self.buffered.len() > MAX_LINE_BYTES {
                return None;
            }
            let mut chunk = [0u8; 1024];
            let read = self.reader.read(&mut chunk).await.ok()?;
            if read == 0 {
                return None;
            }
            self.buffered.extend_from_slice(&chunk[..read]);
        }
    }
}

/// Whether `line` is the secret, compared in constant time.
fn is_secret(line: &str, secret: &str) -> bool {
    line.len() == secret.len()
        && line
            .bytes()
            .zip(secret.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

/// A status line as the status it says, or none, logged, when it says none.
fn status_of(line: &str) -> Option<MoqStatus> {
    match serde_json::from_str::<MoqStatus>(line) {
        Ok(status) => Some(status),
        Err(error) => {
            tracing::warn!(%error, "A moq status line is not a status, so it is passed over");
            None
        }
    }
}

/// One client: admitted once it sends the secret, then sent the latest line and every one after (a push socket), or
/// heard (a status socket), until it goes or the socket closes.
async fn client<S>(
    stream: S,
    secret: String,
    kind: Kind,
    admissions: Arc<AtomicU64>,
    stop: CancellationToken,
) where
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    let (reader, mut writer) = tokio::io::split(stream);
    let mut lines = Lines {
        reader,
        buffered: Vec::new(),
    };
    let first = tokio::select! {
        () = stop.cancelled() => return,
        first = tokio::time::timeout(HANDSHAKE_TIMEOUT, lines.next()) => first,
    };
    let Ok(Some(first)) = first else { return };
    if !is_secret(&first, &secret) {
        tracing::warn!("A client of a moq socket did not give its secret, so it is let go of");
        return;
    }
    admissions.fetch_add(1, Ordering::SeqCst);
    match kind {
        Kind::Push(mut latest, readers) => {
            let _reading = Reading::admit(readers);
            loop {
                let line = latest.borrow_and_update().clone();
                if let Some(line) = line
                    && writer.write_all(line.as_bytes()).await.is_err()
                {
                    return;
                }
                tokio::select! {
                    () = stop.cancelled() => return,
                    changed = latest.changed() => if changed.is_err() { return },
                    // Whatever it sends is passed over; its going ends it.
                    read = lines.next() => if read.is_none() { return },
                }
            }
        }
        Kind::Status(on_status) => loop {
            let line = tokio::select! {
                () = stop.cancelled() => return,
                line = lines.next() => line,
            };
            let Some(line) = line else { return };
            if let Some(status) = status_of(&line) {
                let callback = on_status.lock().clone();
                callback(status);
            }
        },
    }
}
