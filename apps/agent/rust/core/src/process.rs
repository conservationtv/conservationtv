//! Child processes the agent supervises, living and dying with it: `@conservationtv/converge`'s `AttachedProcess`
//! (packages/converge/src/process/process.ts). Started with its log on a file in a directory of its own, watched
//! through its exit and restarted with a backoff, probed until it answers, and stopped when the agent stops. Its pid is
//! recorded in a pidfile only so that the next agent can stop one an agent killed outright orphaned.
//!
//! An unexpected exit is noticed at once, and the process is started again after a backoff that doubles from a second
//! to thirty; the status says so, with the exit code or signal. A process that exits before it ever answered failed to
//! start, and is not restarted behind the caller's back: the start waiting for it fails, and whoever made it
//! (`ensure`'s caller, or the restart after a crash) tries again, through the run's `prepare`.
//!
//! Once the agent is stopping ([`begin_shutdown`]) nothing is started or restarted: a process that exits then, as
//! MediaMTX does on the terminal's own Ctrl-C, stays down. Whatever is still running when the agent gives up waiting
//! for its runtimes is asked to stop all at once, and what doesn't go is killed with everything it started
//! ([`stop_all`]), rather than left to `kill_on_drop`'s SIGKILL: MediaMTX stops the hooks it runs (moq publishers, in
//! process groups of their own) only when it is let stop, and nothing else would.
//!
//! The pieces are public for runtimes that own their process another way: [`find_process`], [`stop_process`],
//! [`ready`], [`answering`], [`alive`] and [`restart_delay`].

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context as _, bail};
use futures_util::future::BoxFuture;
use serde::Serialize;
use tokio::io::{AsyncBufReadExt as _, AsyncRead, BufReader};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use crate::converge::Cancel;

/// Whether a process is up and answering, such as on its admin API. Given a second.
pub type Probe = Arc<dyn Fn() -> BoxFuture<'static, bool> + Send + Sync>;
/// Asks the process with this pid to stop gracefully (SIGTERM when not given). Killing it if it doesn't go is handled.
pub type Stop = Arc<dyn Fn(u32) -> BoxFuture<'static, ()> + Send + Sync>;
/// A step around a start: `prepare` before each (choosing ports, writing config), `configure` once it answers.
pub type Step = Arc<dyn Fn(Cancel) -> BoxFuture<'static, anyhow::Result<()>> + Send + Sync>;
/// Each line the process writes, as it goes in its log: with its secrets hidden, say.
pub type Redact = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// How a runtime's process is told apart from any other, probed, and asked to stop.
#[derive(Clone)]
pub struct ProcessDefinition {
    /// The start of its executable's file name, which tells a reused pid apart from the process.
    pub name: String,
    pub probe: Probe,
    pub stop: Option<Stop>,
    /// How long it may take to answer once started: 10 s by default.
    pub ready_timeout: Duration,
}

/// A graceful stop by SIGINT, for a process that only stops gracefully on it: MediaMTX treats SIGTERM as any other
/// fatal signal and dies at once, leaving the hooks it runs (in process groups of their own) behind. On Windows,
/// where there is no SIGINT to send, as SIGTERM would be.
pub fn interrupt() -> Stop {
    Arc::new(|pid| {
        Box::pin(async move {
            #[cfg(unix)]
            if let Ok(pid) = libc::pid_t::try_from(pid) {
                // SAFETY: sending a signal to a pid has no memory-safety preconditions.
                unsafe { libc::kill(pid, libc::SIGINT) };
            }
            #[cfg(not(unix))]
            terminate(pid);
        })
    })
}

impl ProcessDefinition {
    /// A definition with the default ready timeout and no graceful stop of its own (SIGTERM).
    pub fn new(name: impl Into<String>, probe: Probe) -> Self {
        Self {
            name: name.into(),
            probe,
            stop: None,
            ready_timeout: READY_TIMEOUT,
        }
    }
}

/// What is to run.
#[derive(Clone)]
pub struct Run {
    /// What it is started for: the process running is kept for the same key, and replaced for another.
    pub key: String,
    pub binary: PathBuf,
    pub args: Vec<String>,
    /// The directory to run in; the process's own if not given.
    pub cwd: Option<PathBuf>,
    /// Variables on top of the agent's own.
    pub env: Vec<(String, String)>,
    pub prepare: Option<Step>,
    pub configure: Option<Step>,
    pub redact: Option<Redact>,
}

impl Run {
    /// `binary` with `args`, started for `key`, with nothing around it.
    pub fn new(key: impl Into<String>, binary: impl Into<PathBuf>, args: Vec<String>) -> Self {
        Self {
            key: key.into(),
            binary: binary.into(),
            args,
            cwd: None,
            env: Vec::new(),
            prepare: None,
            configure: None,
            redact: None,
        }
    }
}

/// Where a process is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessState {
    Stopped,
    Starting,
    Running,
    Crashed,
}

/// A process's status, as the agent API serves it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessStatus {
    pub state: ProcessState,
    pub pid: Option<u32>,
    /// How many times it has been started again after it died.
    pub restarts: u32,
    /// Why it last died, or could not be started.
    pub last_error: Option<String>,
}

impl ProcessStatus {
    pub const STOPPED: Self = Self {
        state: ProcessState::Stopped,
        pid: None,
        restarts: 0,
        last_error: None,
    };
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(1);
const READY_TIMEOUT: Duration = Duration::from_secs(10);
const STOP_GRACE: Duration = Duration::from_secs(5);
const RESTART_BASE: Duration = Duration::from_secs(1);
const RESTART_MAX: Duration = Duration::from_secs(30);
const REVIVE_TIMEOUT: Duration = Duration::from_secs(30);

/// How long to wait before starting a process again after it has died `crashes` times in a row.
pub fn restart_delay(crashes: u32) -> Duration {
    RESTART_BASE
        .saturating_mul(2u32.saturating_pow(crashes.saturating_sub(1)))
        .min(RESTART_MAX)
}

/// Whether a process exists at `pid`. Signal 0 checks without sending anything; EPERM means it exists but isn't ours.
#[cfg(unix)]
pub fn alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: kill with signal 0 sends nothing; it only checks the pid.
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Whether a process exists at `pid`.
#[cfg(windows)]
pub fn alive(pid: u32) -> bool {
    windows_name(pid).is_some()
}

/// Whether the process answers its probe, within a second; one that doesn't answer in time counts as no.
pub async fn answering(definition: &ProcessDefinition) -> bool {
    tokio::time::timeout(PROBE_TIMEOUT, (definition.probe)())
        .await
        .unwrap_or(false)
}

/// Waits until the process answers, giving up if `cancel` fires, `gone()` says it died, or it takes too long.
pub async fn ready(
    definition: &ProcessDefinition,
    cancel: &Cancel,
    gone: impl Fn() -> bool,
) -> anyhow::Result<()> {
    let deadline = Instant::now() + definition.ready_timeout;
    while !answering(definition).await {
        if cancel.is_cancelled() {
            bail!("Starting {} was cancelled", definition.name);
        }
        if gone() {
            bail!("{} exited before it was ready", definition.name);
        }
        if Instant::now() > deadline {
            bail!("{} did not answer in time", definition.name);
        }
        tokio::select! {
            () = tokio::time::sleep(Duration::from_millis(100)) => {}
            () = cancel.cancelled() => bail!("Starting {} was cancelled", definition.name),
        }
    }
    Ok(())
}

/// The process recorded in `pidfile`, if it is still alive, really is the one defined (a pid can be reused by an
/// unrelated process), and answers its probe.
pub async fn find_process(pidfile: &Path, definition: &ProcessDefinition) -> Option<u32> {
    let recorded = tokio::fs::read_to_string(pidfile).await.ok()?;
    let pid: u32 = recorded.trim().parse().ok().filter(|pid| *pid > 0)?;
    if !alive(pid) {
        return None;
    }
    // A pid that can't be told apart is not ours: a failing check must never stop the process being started again.
    let name = name_of(pid).await?;
    if !name
        .to_lowercase()
        .starts_with(&definition.name.to_lowercase())
    {
        return None;
    }
    answering(definition).await.then_some(pid)
}

/// Stops the process at `pid`: asks it to stop as defined, or with SIGTERM, then kills it and anything it started if
/// it hasn't gone within the grace period.
pub async fn stop_process(pid: u32, definition: &ProcessDefinition) {
    match &definition.stop {
        Some(stop) => stop(pid).await,
        None => {
            if !terminate(pid) {
                return;
            }
        }
    }
    let deadline = Instant::now() + STOP_GRACE;
    while alive(pid) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if alive(pid) {
        kill_tree(pid).await;
    }
}

/// Asks `pid` to stop: SIGTERM. False when there is no such process.
#[cfg(unix)]
fn terminate(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: sending a signal to a pid has no memory-safety preconditions.
    unsafe { libc::kill(pid, libc::SIGTERM) == 0 }
}

#[cfg(windows)]
fn terminate(pid: u32) -> bool {
    std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// Kills `pid` and everything it started. MediaMTX starts its hooks in groups of their own, so groups won't do.
#[cfg(unix)]
async fn kill_tree(pid: u32) {
    let mut all = descendants(pid).await;
    all.push(pid);
    for each in all {
        if let Ok(each) = libc::pid_t::try_from(each) {
            // SAFETY: as above; one already gone is ignored.
            unsafe { libc::kill(each, libc::SIGKILL) };
        }
    }
}

#[cfg(windows)]
async fn kill_tree(pid: u32) {
    let _ = tokio::process::Command::new("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await;
}

/// Every process descended from `pid`, children before their own children.
#[cfg(unix)]
async fn descendants(pid: u32) -> Vec<u32> {
    let parents = parents().await;
    let mut found = Vec::new();
    let mut queue = std::collections::VecDeque::from([pid]);
    while let Some(next) = queue.pop_front() {
        for (child, parent) in &parents {
            if *parent == next {
                found.push(*child);
                queue.push_back(*child);
            }
        }
    }
    found
}

/// Each process's parent, from /proc: a minimal container has no `ps`.
#[cfg(target_os = "linux")]
async fn parents() -> Vec<(u32, u32)> {
    let mut found = Vec::new();
    let Ok(mut entries) = tokio::fs::read_dir("/proc").await else {
        return found;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let Ok(stat) = tokio::fs::read_to_string(format!("/proc/{pid}/stat")).await else {
            continue;
        };
        // "pid (comm) state ppid …": comm may hold spaces and parentheses, so read on from the last one.
        let Some(close) = stat.rfind(')') else {
            continue;
        };
        let parent = stat[close + 1..]
            .split_whitespace()
            .nth(1)
            .and_then(|parent| parent.parse().ok());
        if let Some(parent) = parent {
            found.push((pid, parent));
        }
    }
    found
}

/// Each process's parent, from `ps`.
#[cfg(all(unix, not(target_os = "linux")))]
async fn parents() -> Vec<(u32, u32)> {
    let Ok(output) = tokio::process::Command::new("ps")
        .args(["-A", "-o", "pid=,ppid="])
        .output()
        .await
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
        })
        .collect()
}

/// The name of the process at `pid`: its executable's file name, or the kernel's (possibly cut short) name for it
/// when the executable can't be read. None when `pid` is one of a process's threads rather than a process, as a
/// recorded pid often is in a fresh container's pid namespace, or there is no such process.
#[cfg(target_os = "linux")]
async fn name_of(pid: u32) -> Option<String> {
    let status = tokio::fs::read_to_string(format!("/proc/{pid}/status"))
        .await
        .ok()?;
    let field = |name: &str| {
        status.lines().find_map(|line| {
            line.strip_prefix(name)?
                .strip_prefix(':')
                .map(|value| value.trim().to_owned())
        })
    };
    if field("Tgid")? != pid.to_string() {
        return None;
    }
    if let Ok(executable) = tokio::fs::read_link(format!("/proc/{pid}/exe")).await {
        // An executable replaced on disk reads as "<path> (deleted)".
        let path = executable
            .to_string_lossy()
            .trim_end_matches(" (deleted)")
            .to_owned();
        return Path::new(&path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned());
    }
    field("Name")
}

#[cfg(all(unix, not(target_os = "linux")))]
async fn name_of(pid: u32) -> Option<String> {
    let output = tokio::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()
        .await
        .ok()?;
    let command = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let name = Path::new(&command)
        .file_name()?
        .to_string_lossy()
        .into_owned();
    (!name.is_empty()).then_some(name)
}

#[cfg(windows)]
async fn name_of(pid: u32) -> Option<String> {
    windows_name(pid)
}

#[cfg(windows)]
fn windows_name(pid: u32) -> Option<String> {
    let output = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().find(|line| line.starts_with('"'))?;
    Some(line.split("\",\"").next()?.trim_matches('"').to_owned())
}

/// Whether the agent is stopping: see [`begin_shutdown`].
static STOPPING: AtomicBool = AtomicBool::new(false);

/// Every child running, by an id of its own across all processes, for [`stop_all`].
static RUNNING: parking_lot::Mutex<Vec<(u64, Child)>> = parking_lot::Mutex::new(Vec::new());
static RUNNING_IDS: AtomicU64 = AtomicU64::new(0);

/// The agent is stopping: from now on no process is started, and none that exits is started again.
pub fn begin_shutdown() {
    STOPPING.store(true, Ordering::SeqCst);
}

/// Processes may be started again: for a host that stopped one agent ([`begin_shutdown`], [`stop_all`]) and starts
/// another in the same process, as the desktop app does.
pub fn end_shutdown() {
    STOPPING.store(false, Ordering::SeqCst);
}

/// Whether the agent is stopping ([`begin_shutdown`]): nothing is to be started.
pub fn stopping() -> bool {
    STOPPING.load(Ordering::SeqCst)
}

/// Stops every child still running, all at once: SIGTERM, then, for any still there after `grace`, SIGKILL for it and
/// everything it started. For when the agent has given up waiting for its runtimes to stop their own. Implies
/// [`begin_shutdown`].
pub async fn stop_all(grace: Duration) {
    begin_shutdown();
    let children: Vec<Child> = RUNNING
        .lock()
        .iter()
        .map(|(_, child)| child.clone())
        .filter(|child| !child.exited())
        .collect();
    if children.is_empty() {
        return;
    }
    tracing::warn!(
        count = children.len(),
        "Stopping the processes still running"
    );
    for child in &children {
        match &child.stop {
            Some(stop) => stop(child.pid).await,
            None => {
                let _ = child.signals.send(Signal::Terminate);
            }
        }
    }
    let _ = tokio::time::timeout(
        grace,
        futures_util::future::join_all(children.iter().map(Child::wait)),
    )
    .await;
    for child in children.iter().filter(|child| !child.exited()) {
        kill_tree(child.pid).await;
        let _ = child.signals.send(Signal::Kill);
    }
    let _ = tokio::time::timeout(
        grace,
        futures_util::future::join_all(children.iter().map(Child::wait)),
    )
    .await;
}

/// What a child's watcher is asked to do.
enum Signal {
    Terminate,
    Kill,
}

/// The process this agent started, what it was started for, whether it ever answered, and whether it has exited.
#[derive(Clone)]
struct Child {
    id: u64,
    pid: u32,
    key: String,
    ready: Arc<AtomicBool>,
    exited: watch::Receiver<bool>,
    signals: mpsc::UnboundedSender<Signal>,
    /// Its definition's graceful stop, for [`stop_all`].
    stop: Option<Stop>,
}

impl Child {
    fn exited(&self) -> bool {
        *self.exited.borrow()
    }

    async fn wait(&self) {
        let mut exited = self.exited.clone();
        let _ = exited.wait_for(|exited| *exited).await;
    }
}

/// What should be running: the run, told apart from another by its generation.
#[derive(Clone)]
struct Wanted {
    generation: u64,
    run: Run,
}

#[derive(Default)]
struct State {
    child: Option<Child>,
    /// What should be running; `None` once stopped.
    wanted: Option<Wanted>,
    crashes: u32,
    restart: Option<JoinHandle<()>>,
    disposed: bool,
}

struct Inner {
    directory: PathBuf,
    definition: ProcessDefinition,
    pidfile: PathBuf,
    log: PathBuf,
    status: watch::Sender<ProcessStatus>,
    state: parking_lot::Mutex<State>,
    /// Runs starts, restarts and stops one at a time, so a restart after a crash never races an `ensure` or a `stop`.
    serially: tokio::sync::Mutex<()>,
    generations: AtomicU64,
}

/// A process the agent supervises.
pub struct AttachedProcess {
    inner: Arc<Inner>,
}

impl AttachedProcess {
    /// A process kept in `directory` (its pidfile and log), told apart and probed by `definition`.
    pub fn new(directory: impl Into<PathBuf>, definition: ProcessDefinition) -> Self {
        let directory = directory.into();
        let pidfile = directory.join(format!("{}.pid", definition.name));
        let log = directory.join(format!("{}.log", definition.name));
        let (status, _) = watch::channel(ProcessStatus::STOPPED);
        Self {
            inner: Arc::new(Inner {
                directory,
                definition,
                pidfile,
                log,
                status,
                state: parking_lot::Mutex::new(State::default()),
                serially: tokio::sync::Mutex::new(()),
                generations: AtomicU64::new(0),
            }),
        }
    }

    /// Its status, live.
    pub fn status(&self) -> watch::Receiver<ProcessStatus> {
        self.inner.status.subscribe()
    }

    /// Its pidfile.
    pub fn pidfile(&self) -> &Path {
        &self.inner.pidfile
    }

    /// Its log file.
    pub fn log(&self) -> &Path {
        &self.inner.log
    }

    /// The directory it keeps its pidfile and log in, and runs in unless the run names another.
    pub fn directory(&self) -> &Path {
        &self.inner.directory
    }

    /// Has `run` running and answering: kept as it is for the same key, replaced for another, started if there is
    /// none (one an agent killed outright left behind is stopped first). Resolves with its pid once it answers and
    /// the run's `configure` has run.
    pub async fn ensure(&self, run: Run, cancel: Cancel) -> anyhow::Result<u32> {
        let generation = self.inner.generations.fetch_add(1, Ordering::Relaxed) + 1;
        self.inner.state.lock().wanted = Some(Wanted {
            generation,
            run: run.clone(),
        });
        let _serially = self.inner.serially.lock().await;
        self.inner.serve(&run, &cancel).await
    }

    /// Stops it, and keeps it stopped, including one orphaned by an agent killed outright.
    pub async fn stop(&self) {
        {
            let mut state = self.inner.state.lock();
            state.wanted = None;
            if let Some(restart) = state.restart.take() {
                restart.abort();
            }
        }
        let _serially = self.inner.serially.lock().await;
        self.inner.halt().await;
        if let Some(orphan) = find_process(&self.inner.pidfile, &self.inner.definition).await {
            stop_process(orphan, &self.inner.definition).await;
        }
        let _ = tokio::fs::remove_file(&self.inner.pidfile).await;
        self.inner.update(|status| {
            status.state = ProcessState::Stopped;
            status.pid = None;
            status.last_error = None;
        });
    }

    /// The agent is stopping: stop watching, and stop the process with it.
    pub async fn dispose(&self) {
        let child = {
            let mut state = self.inner.state.lock();
            state.disposed = true;
            if let Some(restart) = state.restart.take() {
                restart.abort();
            }
            state.child.take()
        };
        if let Some(child) = child {
            stop_child(&child, self.inner.definition.stop.as_ref()).await;
        }
    }
}

impl Drop for AttachedProcess {
    fn drop(&mut self) {
        let mut state = self.inner.state.lock();
        state.disposed = true;
        if let Some(restart) = state.restart.take() {
            restart.abort();
        }
    }
}

/// Asks `child` to stop, as `stop` does or with SIGTERM, then kills it and what it started after the grace period.
async fn stop_child(child: &Child, stop: Option<&Stop>) {
    if child.exited() {
        return;
    }
    match stop {
        Some(stop) => stop(child.pid).await,
        None => {
            let _ = child.signals.send(Signal::Terminate);
        }
    }
    if tokio::time::timeout(STOP_GRACE, child.wait())
        .await
        .is_err()
    {
        kill_tree(child.pid).await;
        let _ = child.signals.send(Signal::Kill);
        child.wait().await;
    }
}

impl Inner {
    async fn serve(self: &Arc<Self>, run: &Run, cancel: &Cancel) -> anyhow::Result<u32> {
        let current = self.state.lock().child.clone();
        let pid = match current {
            Some(child) if child.key == run.key && !child.exited() => child.pid,
            _ => self.replace(run, cancel).await?,
        };
        if let Some(configure) = &run.configure {
            configure(cancel.clone()).await?;
        }
        self.state.lock().crashes = 0;
        self.update(|status| {
            status.state = ProcessState::Running;
            status.pid = Some(pid);
            status.last_error = None;
        });
        Ok(pid)
    }

    /// Stops the process running, if any, so the new one can take its ports, then starts one from `run`. A start
    /// that fails leaves it crashed, saying why.
    async fn replace(self: &Arc<Self>, run: &Run, cancel: &Cancel) -> anyhow::Result<u32> {
        self.halt().await;
        match self.spawn(run, cancel).await {
            Ok(pid) => Ok(pid),
            Err(error) => {
                if !cancel.is_cancelled() {
                    let message = format!("{error:#}");
                    self.update(|status| {
                        status.state = ProcessState::Crashed;
                        status.pid = None;
                        status.last_error = Some(message);
                    });
                }
                Err(error)
            }
        }
    }

    async fn spawn(self: &Arc<Self>, run: &Run, cancel: &Cancel) -> anyhow::Result<u32> {
        let name = &self.definition.name;
        if stopping() {
            bail!("{name} is not started: the connector is stopping");
        }
        self.update(|status| {
            status.state = ProcessState::Starting;
            status.pid = None;
        });
        // An agent that died hard never got to stop its process, so stop that one first. If something else still
        // answers, refuse to start, rather than quietly drive a process this agent doesn't own.
        if let Some(stale) = find_process(&self.pidfile, &self.definition).await {
            stop_process(stale, &self.definition).await;
        }
        if let Some(prepare) = &run.prepare {
            prepare(cancel.clone()).await?;
        }
        if answering(&self.definition).await {
            bail!("Something else is answering in place of {name}");
        }
        tokio::fs::create_dir_all(&self.directory).await?;
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log)
            .with_context(|| format!("Opening {}", self.log.display()))?;
        let mut command = tokio::process::Command::new(&run.binary);
        command
            .args(&run.args)
            .current_dir(run.cwd.as_ref().unwrap_or(&self.directory))
            .envs(run.env.iter().map(|(key, value)| (key, value)))
            .stdin(Stdio::null())
            .kill_on_drop(true);
        match &run.redact {
            None => {
                command.stdout(log.try_clone()?).stderr(log);
            }
            Some(_) => {
                command.stdout(Stdio::piped()).stderr(Stdio::piped());
            }
        }
        let mut process = command
            .spawn()
            .with_context(|| format!("{name} could not be started ({})", run.binary.display()))?;
        let Some(pid) = process.id() else {
            bail!("{name} could not be started: no pid")
        };
        if let Some(redact) = &run.redact {
            let log = Arc::new(parking_lot::Mutex::new(
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.log)?,
            ));
            if let Some(stdout) = process.stdout.take() {
                tokio::spawn(pump(stdout, redact.clone(), log.clone()));
            }
            if let Some(stderr) = process.stderr.take() {
                tokio::spawn(pump(stderr, redact.clone(), log));
            }
        }
        let id = self.generations.fetch_add(1, Ordering::Relaxed) + 1;
        let (exited_tx, exited) = watch::channel(false);
        let (signals, mut requests) = mpsc::unbounded_channel();
        let child = Child {
            id,
            pid,
            key: run.key.clone(),
            ready: Arc::new(AtomicBool::new(false)),
            exited,
            signals,
            stop: self.definition.stop.clone(),
        };
        self.state.lock().child = Some(child.clone());
        let running = RUNNING_IDS.fetch_add(1, Ordering::Relaxed);
        RUNNING.lock().push((running, child.clone()));
        let watcher = Arc::downgrade(self);
        tokio::spawn(async move {
            let status = loop {
                tokio::select! {
                    status = process.wait() => break status,
                    Some(signal) = requests.recv() => match signal {
                        Signal::Kill => { let _ = process.start_kill(); }
                        Signal::Terminate => {
                            if !terminate(pid) { let _ = process.start_kill(); }
                        }
                    },
                }
            };
            exited_tx.send_replace(true);
            RUNNING.lock().retain(|(each, _)| *each != running);
            if let Some(inner) = watcher.upgrade() {
                inner.exited(id, describe_exit(status));
            }
        });
        let _ = tokio::fs::write(&self.pidfile, pid.to_string()).await;
        let gone = {
            let child = child.clone();
            move || child.exited()
        };
        match ready(&self.definition, cancel, gone).await {
            Ok(()) => {
                child.ready.store(true, Ordering::SeqCst);
                Ok(pid)
            }
            Err(error) => {
                // Half started: don't leave it behind.
                self.halt().await;
                Err(error)
            }
        }
    }

    /// The process exited. If nobody asked it to, start it again after a backoff; unless it never answered, when the
    /// start waiting for it fails instead, and whoever made it tries again.
    fn exited(self: &Arc<Self>, id: u64, how: String) {
        let mut state = self.state.lock();
        let Some(child) = state.child.as_ref().filter(|child| child.id == id) else {
            return;
        };
        let ready = child.ready.load(Ordering::SeqCst);
        state.child = None;
        if !ready || state.disposed {
            return;
        }
        if stopping() {
            drop(state);
            tracing::info!(process = %self.definition.name, "{} exited as the connector stops ({how})", self.definition.name);
            return;
        }
        let Some(wanted) = state.wanted.clone() else {
            return;
        };
        state.crashes += 1;
        let delay = restart_delay(state.crashes);
        let me = Arc::downgrade(self);
        state.restart = Some(tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            if let Some(inner) = me.upgrade() {
                inner.revive(wanted).await;
            }
        }));
        drop(state);
        tracing::warn!(process = %self.definition.name, "{} exited unexpectedly ({how})", self.definition.name);
        self.update(|status| {
            status.state = ProcessState::Crashed;
            status.pid = None;
            status.restarts += 1;
            status.last_error = Some(format!("exited unexpectedly ({how})"));
        });
    }

    fn still_wanted(&self, wanted: &Wanted) -> bool {
        let state = self.state.lock();
        !stopping()
            && !state.disposed
            && state
                .wanted
                .as_ref()
                .is_some_and(|now| now.generation == wanted.generation)
    }

    fn revive(self: Arc<Self>, wanted: Wanted) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let outcome = {
                let _serially = self.serially.lock().await;
                if !self.still_wanted(&wanted) {
                    return;
                }
                let cancel = Cancel::new();
                let timeout = {
                    let cancel = cancel.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(REVIVE_TIMEOUT).await;
                        cancel.cancel();
                    })
                };
                let outcome = self.serve(&wanted.run, &cancel).await;
                timeout.abort();
                outcome
            };
            let Err(error) = outcome else { return };
            if !self.still_wanted(&wanted) {
                return;
            }
            let delay = {
                let mut state = self.state.lock();
                state.crashes += 1;
                restart_delay(state.crashes)
            };
            let message = format!("{error:#}");
            self.update(|status| {
                status.state = ProcessState::Crashed;
                status.last_error = Some(message);
            });
            let me = Arc::downgrade(&self);
            let restart = tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                if let Some(inner) = me.upgrade() {
                    inner.revive(wanted).await;
                }
            });
            self.state.lock().restart = Some(restart);
        })
    }

    /// Stops the process this agent started: asks it to stop as defined, or with SIGTERM, then kills it and anything
    /// it started if it hasn't gone within the grace period.
    async fn halt(&self) {
        let child = self.state.lock().child.take();
        if let Some(child) = child {
            stop_child(&child, self.definition.stop.as_ref()).await;
        }
    }

    fn update(&self, change: impl FnOnce(&mut ProcessStatus)) {
        if self.state.lock().disposed {
            return;
        }
        self.status.send_modify(change);
    }
}

fn describe_exit(status: std::io::Result<std::process::ExitStatus>) -> String {
    match status {
        Err(error) => format!("unknown: {error}"),
        Ok(status) => {
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt as _;
                if let Some(signal) = status.signal() {
                    return signal_name(signal);
                }
            }
            match status.code() {
                Some(code) => format!("code {code}"),
                None => "code unknown".to_owned(),
            }
        }
    }
}

#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    match signal {
        libc::SIGTERM => "SIGTERM".to_owned(),
        libc::SIGKILL => "SIGKILL".to_owned(),
        libc::SIGINT => "SIGINT".to_owned(),
        libc::SIGSEGV => "SIGSEGV".to_owned(),
        libc::SIGABRT => "SIGABRT".to_owned(),
        libc::SIGHUP => "SIGHUP".to_owned(),
        libc::SIGPIPE => "SIGPIPE".to_owned(),
        libc::SIGBUS => "SIGBUS".to_owned(),
        other => format!("signal {other}"),
    }
}

/// Each line of `stream` through `redact`, on its way to the log.
async fn pump(
    stream: impl AsyncRead + Unpin,
    redact: Redact,
    log: Arc<parking_lot::Mutex<std::fs::File>>,
) {
    use std::io::Write as _;
    let mut lines = BufReader::new(stream).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let redacted = redact(&line);
        let _ = writeln!(log.lock(), "{redacted}");
    }
}
