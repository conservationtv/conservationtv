//! How a MediaMTX the agent runs tells it that one of its paths is in some state, for as long as it is: a hook
//! (`runOnDemand` while a path is read, `runOnAvailable` while one is published) running a small launcher, whose one
//! request to the agent's hold server on loopback says which path (MediaMTX gives it `MTX_PATH`) and, by staying open,
//! for how long. MediaMTX stops the hook when the state ends, which closes the request. A launcher also gives up its
//! request once MediaMTX is gone (its parent changes): outside Windows, MediaMTX starts commands in their own process
//! group and doesn't kill them when it dies, so a crashed MediaMTX's launchers would otherwise hold their paths
//! forever.
//!
//! The launcher is the agent's own executable, run as `<agent> mediamtx-hold <port> <secret>` ([`LAUNCHER_COMMAND`]):
//! the host dispatches that to [`run_launcher`] before anything else. The TypeScript agent wrote a Node script for it;
//! the Rust agent has no Node to run one with.
//!
//! The command's text is the same for every path and for as long as the server listens: the agent's own state, such as
//! a renewed token, never reaches MediaMTX's config through it, so a path whose hook it is never changes for it.

use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use rand::RngCore as _;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, Notify, oneshot, watch};
use tokio::task::JoinHandle;

use crate::command::mediamtx_command;

/// The first argument the agent's executable is run with as a launcher.
pub const LAUNCHER_COMMAND: &str = "mediamtx-hold";

/// How long a request has to say which path it holds.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

/// The longest request head the server reads.
const MAX_HEAD_BYTES: usize = 8 * 1024;

/// Ends a launcher's request from the agent's side, and with it the launcher: MediaMTX runs it again while its path
/// is still wanted.
#[derive(Clone)]
pub struct End(Arc<Notify>);

impl End {
    pub fn end(&self) {
        self.0.notify_one();
    }
}

/// Lets go of a path once its launcher's request closes.
pub type Release = Box<dyn FnOnce() + Send>;

/// A path held: how to let go of it once its launcher's request closes; or `None` to refuse a path that is not the
/// agent's to hold.
pub type Hold = Arc<dyn Fn(&str, End) -> Option<Release> + Send + Sync>;

struct Listening {
    port: u16,
    task: JoinHandle<()>,
    /// Cuts every request still held, and every one still to be: a flag, not a notification, so a request not yet
    /// waiting when it is cut sees it too.
    cut: watch::Sender<bool>,
}

/// The hold server: each launcher's request holds its path, through `hold`, until it closes. Listens on loopback, on a
/// port of the system's choosing, from the first [`PathHolds::command`] until [`PathHolds::close`].
pub struct PathHolds {
    /// Keeps anything else on the machine from holding a path: it is only in the hook's command.
    secret: String,
    hold: Hold,
    listening: Mutex<Option<Listening>>,
}

impl PathHolds {
    pub fn new(hold: Hold) -> Self {
        let mut bytes = [0u8; 18];
        rand::rng().fill_bytes(&mut bytes);
        let secret = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
        Self {
            secret,
            hold,
            listening: Mutex::new(None),
        }
    }

    /// The command MediaMTX is to run for a held path: `launcher` (the agent's executable) as a launcher, asking this
    /// server. The same for as long as the server listens.
    pub async fn command(&self, launcher: &Path) -> anyhow::Result<String> {
        let port = self.listen().await?;
        let launcher = launcher.to_string_lossy();
        mediamtx_command(&[
            launcher.as_ref(),
            LAUNCHER_COMMAND,
            &port.to_string(),
            &self.secret,
        ])
    }

    /// Stop listening. Launchers' requests still held are cut: one whose MediaMTX has gone may never end its own.
    pub async fn close(&self) {
        if let Some(listening) = self.listening.lock().await.take() {
            listening.task.abort();
            listening.cut.send_replace(true);
        }
    }

    /// The agent is stopping: as [`Self::close`], without waiting.
    pub fn dispose(&self) {
        if let Ok(mut listening) = self.listening.try_lock()
            && let Some(listening) = listening.take()
        {
            listening.task.abort();
            listening.cut.send_replace(true);
        }
    }

    /// The server, started once.
    async fn listen(&self) -> anyhow::Result<u16> {
        let mut listening = self.listening.lock().await;
        if let Some(listening) = listening.as_ref() {
            return Ok(listening.port);
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let (cut, _) = watch::channel(false);
        let prefix = format!("/{}/", self.secret);
        let hold = self.hold.clone();
        let task = tokio::spawn(serve(listener, prefix, hold, cut.subscribe()));
        *listening = Some(Listening { port, task, cut });
        Ok(port)
    }
}

impl Drop for PathHolds {
    fn drop(&mut self) {
        self.dispose();
    }
}

async fn serve(listener: TcpListener, prefix: String, hold: Hold, cut: watch::Receiver<bool>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        tokio::spawn(held(stream, prefix.clone(), hold.clone(), cut.clone()));
    }
}

/// The request head's path, once it has all come.
async fn request_path(stream: &mut TcpStream) -> Option<String> {
    let mut head = Vec::new();
    let mut buffer = [0u8; 1024];
    while !head.windows(4).any(|window| window == b"\r\n\r\n") {
        let read = stream.read(&mut buffer).await.ok()?;
        if read == 0 || head.len() + read > MAX_HEAD_BYTES {
            return None;
        }
        head.extend_from_slice(&buffer[..read]);
    }
    let head = String::from_utf8_lossy(&head);
    let mut line = head.lines().next()?.split(' ');
    let (_method, target) = (line.next()?, line.next()?);
    Some(target.to_owned())
}

/// A launcher's request: the path it names is held until the request closes, or the agent ends it. Anything else is
/// refused.
async fn held(mut stream: TcpStream, prefix: String, hold: Hold, mut cut: watch::Receiver<bool>) {
    let Ok(Some(target)) = tokio::time::timeout(REQUEST_TIMEOUT, request_path(&mut stream)).await
    else {
        return;
    };
    let ended = Arc::new(Notify::new());
    let release = target
        .strip_prefix(&prefix)
        .and_then(|path| hold(path, End(ended.clone())));
    let Some(release) = release else {
        let _ = stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return;
    };
    let (closed_tx, closed) = oneshot::channel::<()>();
    let (mut reading, mut writing) = stream.into_split();
    let opened = writing
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n")
        .await;
    if opened.is_ok() {
        // Held until the launcher closes its side, the agent ends it, or the server stops.
        tokio::spawn(async move {
            let mut sink = [0u8; 64];
            while matches!(reading.read(&mut sink).await, Ok(read) if read > 0) {}
            let _ = closed_tx.send(());
        });
        tokio::select! {
            _ = closed => {}
            () = ended.notified() => {}
            _ = cut.wait_for(|cut| *cut) => {}
        }
        let _ = writing.shutdown().await;
    }
    release();
}

/// The launcher's body, given the arguments after [`LAUNCHER_COMMAND`] (`<port> <secret>`): one request to the hold
/// server for `MTX_PATH`, held open until it ends, MediaMTX (this process's parent) is gone, or the process is stopped.
/// Never returns: exits 0 once let go, 1 if the request failed.
pub fn run_launcher(args: &[String]) -> ! {
    let (Some(port), Some(secret)) = (args.first(), args.get(1)) else {
        std::process::exit(1)
    };
    let path = std::env::var("MTX_PATH").unwrap_or_default();
    watch_parent();
    let Ok(mut stream) =
        std::net::TcpStream::connect(("127.0.0.1", port.parse::<u16>().unwrap_or(0)))
    else {
        std::process::exit(1)
    };
    let request = format!(
        "GET /{secret}/{path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        std::process::exit(1);
    }
    let mut sink = [0u8; 256];
    loop {
        match stream.read(&mut sink) {
            Ok(0) => std::process::exit(0),
            Ok(_) => {}
            Err(_) => std::process::exit(1),
        }
    }
}

/// Exits once this process's parent changes: MediaMTX is gone, and nothing will stop this launcher otherwise.
#[cfg(unix)]
fn watch_parent() {
    // SAFETY: getppid has no preconditions and cannot fail.
    let parent = unsafe { libc::getppid() };
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_secs(1));
            // SAFETY: as above.
            if unsafe { libc::getppid() } != parent {
                std::process::exit(0);
            }
        }
    });
}

/// On Windows MediaMTX kills the commands it started when it dies.
#[cfg(not(unix))]
fn watch_parent() {}

/// The agent's own executable, as a launcher is run from.
pub fn launcher_executable() -> anyhow::Result<PathBuf> {
    Ok(std::env::current_exe()?)
}
