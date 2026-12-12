//! The local sockets the agent hosts for the moq CLIs it runs, one per use per process, each named by a flag of the
//! CLI's own (conservationtv/moq, CONSERVATIONTV.md there): the TypeScript agent's gateway/streams/sockets.ts.
//!
//! ```text
//!   --relays-socket               agent ─▶ CLI   the relays to hold, `[{"url","cost","token","upstream":true}]`,
//!   (MOQ_RELAYS_SOCKET)                          always the whole list: a renewed token, or a relay moved to, is a
//!                                                new line, presented in band or dialled without restarting
//!   --rendition-selection-socket  agent ─▶ CLI   the size a show draws an OBS input at, `{"width","height"}` or
//!   (MOQ_RENDITION_SELECTION_SOCKET)             `null` for the best (inputs/drawn_sizes.rs)
//!   --status-socket               CLI ─▶ agent   how each of its relay links is doing: `connected`, `refused` (with
//!   (MOQ_STATUS_SOCKET)                          the relay's kind), `goaway`, `ended`, one line per link per change
//! ```
//!
//! A client's first line is the host's secret (`MOQ_SOCKET_SECRET` in the CLI's environment), compared before anything
//! else is read or sent: a Windows named pipe can be opened by any user of the machine. Every line after it is one JSON
//! value. An agent → CLI socket sends its latest value as a client is admitted and every value after it.
//!
//! On macOS and Linux each socket is a Unix socket in a folder of the host's own (`0700`, each socket `0600`), beneath
//! `/tmp`: macOS caps a socket's path at 104 bytes. On Windows each is a named pipe. A socket's path is the same for as
//! long as the host runs, so a command naming it (a MediaMTX path's `runOnInit`) never changes with a renewal.
//!
//! TODO: the gateway's publishers host the same sockets; move this beside them into a shared crate once both exist.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use base64::Engine as _;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{
    AsyncBufReadExt, AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// How long a client has to send the secret before it is let go.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// The longest line a socket reads: a status is a few dozen bytes, and the secret 64.
const MAX_LINE_BYTES: usize = 4096;

/// A relay for the CLI to hold: where (the relay URL at the session's root), its cost (the lower, the more traffic it
/// is routed), the token presented to it, and that its routes come from upstream only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RelayEntry {
    pub url: String,
    pub cost: u32,
    pub token: String,
    pub upstream: bool,
}

/// A size, in pixels: what a rendition selection socket sends, `null` asking for the best.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct RenditionSize {
    pub width: u32,
    pub height: u32,
}

/// Why a relay refused the CLI's session or a token presented on it, as the CLI tells it from the relay's close code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RefusalKind {
    Expired,
    Forbidden,
    Malformed,
    Refused,
}

/// One line a CLI sends on its status socket, about one of its relay links (its URL at the session's root; none for a
/// relay that reads its token from the path).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum MoqStatus {
    Connected {
        url: Option<String>,
    },
    Refused {
        kind: RefusalKind,
        url: Option<String>,
    },
    Goaway {
        url: Option<String>,
    },
    Ended {
        url: Option<String>,
    },
}

impl MoqStatus {
    /// The relay the status is about, as its origin alone (never a path, which may hold a token), or `a relay`.
    pub fn relay(&self) -> String {
        let url = match self {
            Self::Connected { url }
            | Self::Refused { url, .. }
            | Self::Goaway { url }
            | Self::Ended { url } => url,
        };
        url.as_deref()
            .and_then(|url| url::Url::parse(url).ok())
            .map(|url| url.origin().ascii_serialization())
            .unwrap_or_else(|| "a relay".to_owned())
    }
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

/// A socket the agent sends to: each client admitted is sent the latest value at once, and every value set after it,
/// one JSON line each. Setting the value it already has sends nothing.
#[derive(Clone)]
pub struct PushSocket {
    path: String,
    line: watch::Sender<Option<String>>,
    readers: Arc<AtomicUsize>,
}

impl PushSocket {
    /// Where the socket is.
    pub fn path(&self) -> &str {
        &self.path
    }

    /// The value to send from now on, to every client and each one admitted later.
    pub fn set<T: Serialize>(&self, value: &T) {
        let Ok(line) = serde_json::to_string(value) else {
            return;
        };
        self.line.send_if_modified(|current| {
            if current.as_deref() == Some(line.as_str()) {
                return false;
            }
            *current = Some(line);
            true
        });
    }

    /// How many clients are admitted now.
    pub fn readers(&self) -> usize {
        self.readers.load(Ordering::SeqCst)
    }
}

/// What a hosted socket does with its admitted clients.
#[derive(Clone)]
enum Role {
    Push(PushSocket),
    Status(Arc<Mutex<OnStatus>>),
}

struct Hosted {
    role: Role,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

/// The agent's local sockets for the moq CLIs one part of it runs, each by its use and a name of its owner's (a
/// preview, a stream): asking for one again gives the one already hosted, at the same path. Hosted until it is closed,
/// by name or with the rest.
pub struct MoqSockets {
    secret: String,
    /// This host's own: a folder on POSIX, a prefix of pipe names on Windows.
    own: Mutex<Option<String>>,
    hosted: Mutex<HashMap<String, (SocketUse, String, Hosted)>>,
}

impl Default for MoqSockets {
    fn default() -> Self {
        Self::new()
    }
}

impl MoqSockets {
    pub fn new() -> Self {
        let bytes: [u8; 32] = rand::random();
        Self {
            secret: hex::encode(bytes),
            own: Mutex::new(None),
            hosted: Mutex::new(HashMap::new()),
        }
    }

    /// The secret every client sends first, given to each CLI as `MOQ_SOCKET_SECRET`.
    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// Where the socket for `use` by `name` is, hosted or not: the same for as long as the host runs.
    pub fn path_of(&self, socket: SocketUse, name: &str) -> String {
        let digest = Sha256::digest(format!("{}\0{name}", socket.as_str()).as_bytes());
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest);
        let id = &encoded[..16];
        if cfg!(windows) {
            return format!(r"\\.\pipe\{}-{id}", self.own());
        }
        PathBuf::from(self.own())
            .join(format!("{id}.sock"))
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

    /// The status socket by `name`, telling `on_status` each status from now on (`--status-socket`).
    pub fn status(&self, name: &str, on_status: OnStatus) {
        let path = self.path_of(SocketUse::Status, name);
        let mut hosted = self.hosted.lock();
        if let Some((
            _,
            _,
            Hosted {
                role: Role::Status(callback),
                ..
            },
        )) = hosted.get(&path)
        {
            *callback.lock() = on_status;
            return;
        }
        let role = Role::Status(Arc::new(Mutex::new(on_status)));
        let host = self.host(path.clone(), role);
        hosted.insert(path, (SocketUse::Status, name.to_owned(), host));
    }

    fn push(&self, socket: SocketUse, name: &str) -> PushSocket {
        let path = self.path_of(socket, name);
        let mut hosted = self.hosted.lock();
        if let Some((
            _,
            _,
            Hosted {
                role: Role::Push(push),
                ..
            },
        )) = hosted.get(&path)
        {
            return push.clone();
        }
        let (line, _) = watch::channel(None);
        let push = PushSocket {
            path: path.clone(),
            line,
            readers: Arc::new(AtomicUsize::new(0)),
        };
        let host = self.host(path.clone(), Role::Push(push.clone()));
        hosted.insert(path, (socket, name.to_owned(), host));
        push
    }

    fn host(&self, path: String, role: Role) -> Hosted {
        let cancel = CancellationToken::new();
        let task = tokio::spawn(listen(
            path,
            self.secret.clone(),
            role.clone(),
            cancel.clone(),
        ));
        Hosted { role, cancel, task }
    }

    /// Stop hosting the socket for `use` by `name`, if it is hosted.
    pub async fn close(&self, socket: SocketUse, name: &str) {
        let path = self.path_of(socket, name);
        let removed = self.hosted.lock().remove(&path);
        if let Some((_, _, hosted)) = removed {
            shut(path, hosted).await;
        }
    }

    /// Stop hosting every socket but those named in `kept`.
    pub async fn keep(&self, kept: &[(SocketUse, String)]) {
        let keep: Vec<String> = kept
            .iter()
            .map(|(socket, name)| self.path_of(*socket, name))
            .collect();
        let gone: Vec<(String, Hosted)> = {
            let mut hosted = self.hosted.lock();
            let paths: Vec<String> = hosted
                .keys()
                .filter(|path| !keep.contains(path))
                .cloned()
                .collect();
            paths
                .into_iter()
                .filter_map(|path| hosted.remove(&path).map(|(_, _, host)| (path, host)))
                .collect()
        };
        for (path, host) in gone {
            shut(path, host).await;
        }
    }

    /// Stop hosting every socket, and remove the host's folder.
    pub async fn dispose(&self) {
        self.keep(&[]).await;
        let own = self.own.lock().take();
        if let Some(own) = own
            && !cfg!(windows)
        {
            let _ = tokio::fs::remove_dir_all(own).await;
        }
    }

    /// This host's folder (POSIX: made on first use, only the agent's user may enter it) or pipe prefix (Windows).
    fn own(&self) -> String {
        let mut own = self.own.lock();
        if let Some(own) = own.as_ref() {
            return own.clone();
        }
        let made = if cfg!(windows) {
            format!("ctv-{}", hex::encode(rand::random::<[u8; 6]>()))
        } else {
            own_folder()
        };
        *own = Some(made.clone());
        made
    }
}

/// A folder of this host's own beneath `/tmp`, `0700`.
fn own_folder() -> String {
    loop {
        let candidate =
            PathBuf::from("/tmp").join(format!("ctv-{}", hex::encode(rand::random::<[u8; 4]>())));
        match std::fs::create_dir(&candidate) {
            Ok(()) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt as _;
                    let _ = std::fs::set_permissions(
                        &candidate,
                        std::fs::Permissions::from_mode(0o700),
                    );
                }
                return candidate.to_string_lossy().into_owned();
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                tracing::error!(%error, "the moq sockets' folder could not be made");
                return "/tmp".to_owned();
            }
        }
    }
}

async fn shut(path: String, hosted: Hosted) {
    hosted.cancel.cancel();
    let _ = hosted.task.await;
    if !cfg!(windows) {
        let _ = tokio::fs::remove_file(path).await;
    }
}

/// Listens at `path` until cancelled, serving each client as `role` says.
async fn listen(path: String, secret: String, role: Role, cancel: CancellationToken) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = tokio::fs::remove_file(&path).await;
        let listener = match tokio::net::UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(error) => {
                tracing::error!(%error, "a moq socket could not listen");
                return;
            }
        };
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        loop {
            tokio::select! {
                () = cancel.cancelled() => return,
                accepted = listener.accept() => match accepted {
                    Ok((stream, _)) => { tokio::spawn(serve(stream, secret.clone(), role.clone(), cancel.clone())); }
                    Err(error) => tracing::error!(%error, "a moq socket failed"),
                },
            }
        }
    }
    #[cfg(windows)]
    {
        use tokio::net::windows::named_pipe::ServerOptions;
        let mut first = true;
        loop {
            let server = match ServerOptions::new()
                .first_pipe_instance(first)
                .create(&path)
            {
                Ok(server) => server,
                Err(error) => {
                    tracing::error!(%error, "a moq socket could not listen");
                    return;
                }
            };
            first = false;
            tokio::select! {
                () = cancel.cancelled() => return,
                connected = server.connect() => match connected {
                    Ok(()) => { tokio::spawn(serve(server, secret.clone(), role.clone(), cancel.clone())); }
                    Err(error) => tracing::error!(%error, "a moq socket failed"),
                },
            }
        }
    }
}

/// One client: admitted once it sends the secret, then served as `role` says until it goes or the socket closes.
async fn serve<S>(stream: S, secret: String, role: Role, cancel: CancellationToken)
where
    S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
{
    let (read, mut write) = tokio::io::split(stream);
    let mut lines = BufReader::new(read);
    let mut first = String::new();
    let given = tokio::time::timeout(HANDSHAKE_TIMEOUT, read_line(&mut lines, &mut first)).await;
    if !matches!(given, Ok(Ok(true))) || !same(first.trim_end_matches(['\r', '\n']), &secret) {
        tracing::warn!("a client of a moq socket did not give its secret, so it is let go of");
        return;
    }
    match role {
        Role::Push(push) => {
            push.readers.fetch_add(1, Ordering::SeqCst);
            let mut line = push.line.subscribe();
            let mut sink = String::new();
            loop {
                let current = line.borrow_and_update().clone();
                if let Some(current) = current
                    && write
                        .write_all(format!("{current}\n").as_bytes())
                        .await
                        .is_err()
                {
                    break;
                }
                tokio::select! {
                    () = cancel.cancelled() => break,
                    changed = line.changed() => if changed.is_err() { break },
                    // The CLI sends nothing more: reading tells when it goes.
                    read = read_line(&mut lines, &mut sink) => if !matches!(read, Ok(true)) { break },
                }
            }
            push.readers.fetch_sub(1, Ordering::SeqCst);
        }
        Role::Status(on_status) => loop {
            let mut text = String::new();
            tokio::select! {
                () = cancel.cancelled() => break,
                read = read_line(&mut lines, &mut text) => {
                    if !matches!(read, Ok(true)) { break }
                    match serde_json::from_str::<MoqStatus>(text.trim_end_matches(['\r', '\n'])) {
                        Ok(status) => {
                            let callback = on_status.lock().clone();
                            callback(status);
                        }
                        Err(error) => tracing::warn!(%error, "a moq status line is not a status, so it is passed over"),
                    }
                }
            }
        },
    }
}

/// Reads one line into `line`: false at the end, an error for one longer than [`MAX_LINE_BYTES`].
async fn read_line<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    line: &mut String,
) -> std::io::Result<bool> {
    line.clear();
    let mut limited = (&mut *reader).take(MAX_LINE_BYTES as u64);
    let read = tokio::io::AsyncBufReadExt::read_line(&mut limited, line).await?;
    if read == 0 {
        return Ok(false);
    }
    if !line.ends_with('\n') && read >= MAX_LINE_BYTES {
        return Err(std::io::Error::other("line too long"));
    }
    Ok(true)
}

/// Whether `given` is the secret, compared in constant time.
fn same(given: &str, secret: &str) -> bool {
    let (given, secret) = (given.as_bytes(), secret.as_bytes());
    given.len() == secret.len()
        && given
            .iter()
            .zip(secret)
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}
