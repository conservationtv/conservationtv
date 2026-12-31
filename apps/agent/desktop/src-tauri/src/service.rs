//! Running the agent as a service: started when the person logs in and kept running, whether or not the app is
//! open, until they turn it off. It is this executable, run as `<exe> service --data <dir> --logs <dir>` without a
//! window ([`run`]), with the app's own settings and secrets (ctv_agent_app's store.rs), and it logs to `service.log` beside the app's
//! log.
//!
//! It runs as the person, in their session, as OBS does, by each OS's own manager of a user's services:
//!
//! - macOS: a launchd agent, `~/Library/LaunchAgents/tv.conservation.agent.service.plist`;
//! - Linux: a systemd user unit, `~/.config/systemd/user/tv.conservation.agent.service`;
//! - Windows: a scheduled task run at logon, `Conservation.tv Agent`.
//!
//! launchd and systemd restart it when it fails, not when it ends on purpose: it ends on purpose when another already
//! runs, or when the app isn't set up. Task Scheduler restarts a task only when it fails to launch, not when it exits
//! with an error, so on Windows the service starts itself again after it fails or panics ([`run`]).
//!
//! It is installed from where the app is, so not from a place that goes away: on macOS, a quarantined app run where it
//! was downloaded (App Translocation's random copy, gone at restart) or from a mounted disk image.
//!
//! Installing and uninstalling wait for each other, so one started while the other runs can't undo it halfway.
//!
//! The agent runs in one process at a time. While the service is installed the window's app doesn't run it, but
//! follows the service's over its control socket (a Unix socket in the data directory; a named pipe on Windows): one
//! JSON [`Snapshot`] a line, the first on connecting and one on each change. A line `stop` sent to it stops the
//! service, as SIGTERM does (Windows has no SIGTERM to send).
//!
//! What was installed, from which executable and version, is kept as `service.json` in the data directory: an app
//! moved or updated installs its service again, so the service runs the app's own build.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context as _, bail};
use ctv_agent_app::runner::{Runner, Snapshot, Status};
use ctv_agent_app::store::Store;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// The argument that runs this executable as the service.
pub const ARGUMENT: &str = "service";
/// The service's name: the app's identifier, and what it is.
const LABEL: &str = "tv.conservation.agent.service";
const RECORD_FILE: &str = "service.json";
const LOG_FILE: &str = "service.log";
/// How long a stopping service is waited for: the runner's stop deadline, then what it runs, with time to spare.
const STOP_WAIT: Duration = Duration::from_secs(30);
/// How long the window's app waits for an installed service to answer before it says it isn't.
const ANSWER_WAIT: Duration = Duration::from_secs(15);
/// How often the window's app tries the service's control socket while it isn't answering.
const RECONNECT: Duration = Duration::from_secs(1);
/// How long the service waits after its agent failed to start before trying again: at login, the network or the
/// studio may not be there yet.
const RETRY_START: Duration = Duration::from_secs(30);

/// Held while the service is installed or uninstalled, so neither runs over the other.
static CHANGING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// What was installed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    executable: PathBuf,
    version: String,
}

impl Record {
    fn current() -> anyhow::Result<Self> {
        Ok(Self {
            executable: std::env::current_exe().context("This app's executable isn't known")?,
            version: env!("CARGO_PKG_VERSION").to_owned(),
        })
    }
}

/// Refuse to install from somewhere that won't be there at the next login: on macOS, App Translocation's copy of a
/// quarantined app, or a mounted disk image.
fn refuse_temporary(executable: &Path) -> anyhow::Result<()> {
    if cfg!(target_os = "macos") {
        let path = executable.to_string_lossy();
        if path.contains("/AppTranslocation/") || path.starts_with("/Volumes/") {
            bail!(
                "The app is running from a temporary place ({path}). Move it to Applications, open it from there, and turn this on again."
            );
        }
    }
    Ok(())
}

fn read_record(data: &Path) -> Option<Record> {
    let text = std::fs::read_to_string(data.join(RECORD_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Whether the service is installed.
pub fn installed(data: &Path) -> bool {
    data.join(RECORD_FILE).exists()
}

/// Whether the installed service runs this app's own build, from where it is now.
pub fn current(data: &Path) -> bool {
    read_record(data).is_some_and(|record| Record::current().is_ok_and(|current| current == record))
}

/// Install the service and start it, in place of one installed before: once that one has stopped.
pub async fn install(data: &Path, logs: &Path) -> anyhow::Result<()> {
    let _changing = CHANGING.lock().await;
    let record = Record::current()?;
    refuse_temporary(&record.executable)?;
    if let Err(error) = os::remove(data).await {
        tracing::debug!(error = %format!("{error:#}"), "No service was removed");
    }
    wait_gone(data).await?;
    let arguments = vec![
        ARGUMENT.to_owned(),
        "--data".to_owned(),
        data.to_string_lossy().into_owned(),
        "--logs".to_owned(),
        logs.to_string_lossy().into_owned(),
    ];
    std::fs::create_dir_all(data).with_context(|| format!("{} can't be made", data.display()))?;
    std::fs::write(
        data.join(RECORD_FILE),
        serde_json::to_string_pretty(&record)?,
    )
    .context("The service's record can't be written")?;
    if let Err(error) = os::add(data, &record.executable, &arguments).await {
        let _ = os::remove(data).await;
        let _ = std::fs::remove_file(data.join(RECORD_FILE));
        return Err(error);
    }
    tracing::info!(executable = %record.executable.display(), "Installed the service");
    Ok(())
}

/// Stop the service and uninstall it: resolves once it has stopped. One the OS no longer has (removed by hand, or by
/// a cleaner) is uninstalled all the same.
pub async fn uninstall(data: &Path) -> anyhow::Result<()> {
    let _changing = CHANGING.lock().await;
    os::remove(data).await?;
    wait_gone(data).await?;
    match std::fs::remove_file(data.join(RECORD_FILE)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err(error).context("The service's record can't be removed");
        }
        _ => {}
    }
    tracing::info!("Uninstalled the service");
    Ok(())
}

/// Wait for a service running to stop: until its control socket no longer answers.
async fn wait_gone(data: &Path) -> anyhow::Result<()> {
    let deadline = Instant::now() + STOP_WAIT;
    while control::connect(data).await.is_ok() {
        if Instant::now() > deadline {
            bail!(
                "The service didn't stop within {} seconds",
                STOP_WAIT.as_secs()
            );
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Ok(())
}

/// Run a command the OS manages services with, failing with what it said when it fails.
async fn command(program: &str, arguments: &[&str]) -> anyhow::Result<()> {
    let mut command = tokio::process::Command::new(program);
    command.args(arguments).stdin(std::process::Stdio::null());
    // No console window flashing up from the window's app.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let output = command
        .output()
        .await
        .with_context(|| format!("{program} can't be run"))?;
    if !output.status.success() {
        let said = String::from_utf8_lossy(&output.stderr);
        let said = said.trim();
        let said = if said.is_empty() {
            String::from_utf8_lossy(&output.stdout).trim().to_owned()
        } else {
            said.to_owned()
        };
        bail!(
            "{program} {} failed: {said}",
            arguments.first().unwrap_or(&"")
        );
    }
    Ok(())
}

/// Text to put in an XML document.
fn xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(target_os = "macos")]
mod os {
    //! A launchd agent in the person's GUI domain: run at login, and again if it fails.

    use super::{LABEL, command, xml};
    use anyhow::Context as _;
    use std::path::{Path, PathBuf};

    fn plist() -> anyhow::Result<PathBuf> {
        let home = std::env::var_os("HOME").context("HOME isn't set")?;
        Ok(PathBuf::from(home)
            .join("Library/LaunchAgents")
            .join(format!("{LABEL}.plist")))
    }

    fn domain() -> String {
        // SAFETY: getuid has no preconditions and can't fail.
        format!("gui/{}", unsafe { libc::getuid() })
    }

    pub async fn add(_data: &Path, executable: &Path, arguments: &[String]) -> anyhow::Result<()> {
        let path = plist()?;
        let program = std::iter::once(executable.to_string_lossy().into_owned())
            .chain(arguments.iter().cloned())
            .map(|argument| format!("    <string>{}</string>\n", xml(&argument)))
            .collect::<String>();
        let text = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
{program}  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>ExitTimeOut</key>
  <integer>30</integer>
</dict>
</plist>
"#
        );
        if let Some(directory) = path.parent() {
            std::fs::create_dir_all(directory)?;
        }
        std::fs::write(&path, text)
            .with_context(|| format!("{} can't be written", path.display()))?;
        command(
            "launchctl",
            &["bootstrap", &domain(), &path.to_string_lossy()],
        )
        .await
    }

    pub async fn remove(_data: &Path) -> anyhow::Result<()> {
        let path = plist()?;
        // Booting out what isn't loaded fails, which says nothing: it's gone with its plist.
        let _ = command("launchctl", &["bootout", &format!("{}/{LABEL}", domain())]).await;
        match std::fs::remove_file(&path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                Err(error).with_context(|| format!("{} can't be removed", path.display()))
            }
            _ => Ok(()),
        }
    }
}

#[cfg(target_os = "linux")]
mod os {
    //! A systemd user unit: started at login, and again if it fails. The agent stops what it runs itself, so only it
    //! is sent SIGTERM; what's left after the timeout is killed.

    use super::{LABEL, command};
    use anyhow::Context as _;
    use std::path::{Path, PathBuf};

    /// The unit: its name already ends `.service`.
    const UNIT: &str = LABEL;

    fn unit() -> anyhow::Result<PathBuf> {
        let config = match std::env::var_os("XDG_CONFIG_HOME").filter(|value| !value.is_empty()) {
            Some(config) => PathBuf::from(config),
            None => {
                PathBuf::from(std::env::var_os("HOME").context("HOME isn't set")?).join(".config")
            }
        };
        Ok(config.join("systemd/user").join(UNIT))
    }

    /// An argument as systemd reads `ExecStart`: quoted, with its own specifiers and variables escaped.
    fn quoted(argument: &str) -> String {
        let escaped = argument
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('%', "%%")
            .replace('$', "$$");
        format!("\"{escaped}\"")
    }

    pub async fn add(_data: &Path, executable: &Path, arguments: &[String]) -> anyhow::Result<()> {
        let path = unit()?;
        let start = std::iter::once(executable.to_string_lossy().into_owned())
            .chain(arguments.iter().cloned())
            .map(|argument| quoted(&argument))
            .collect::<Vec<_>>()
            .join(" ");
        let text = format!(
            "[Unit]\nDescription=Conservation.tv Agent\nAfter=network-online.target\n\n\
             [Service]\nExecStart={start}\nRestart=on-failure\nRestartSec=5\nKillMode=mixed\nTimeoutStopSec=30\n\n\
             [Install]\nWantedBy=default.target\n"
        );
        if let Some(directory) = path.parent() {
            std::fs::create_dir_all(directory)?;
        }
        std::fs::write(&path, text)
            .with_context(|| format!("{} can't be written", path.display()))?;
        command("systemctl", &["--user", "daemon-reload"]).await?;
        command("systemctl", &["--user", "enable", "--now", UNIT]).await
    }

    pub async fn remove(_data: &Path) -> anyhow::Result<()> {
        let path = unit()?;
        // Disabling a unit that isn't there fails, which says nothing: it's gone with its file.
        let _ = command("systemctl", &["--user", "disable", "--now", UNIT]).await;
        match std::fs::remove_file(&path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                Err(error).with_context(|| format!("{} can't be removed", path.display()))
            }
            Ok(()) => command("systemctl", &["--user", "daemon-reload"]).await,
            Err(_) => Ok(()),
        }
    }
}

#[cfg(windows)]
mod os {
    //! A scheduled task, run at the person's logon in their session; the service starts itself again if it fails
    //! (`run`), since the task restarts it only when it fails to launch. Windows has no SIGTERM:
    //! it is asked to stop over its control socket, and ended only if it doesn't.

    use super::{STOP_WAIT, command, control, xml};
    use anyhow::Context as _;
    use std::path::Path;
    use std::time::Instant;

    const TASK: &str = "Conservation.tv Agent";

    /// The person the task runs as.
    fn user() -> String {
        let name = std::env::var("USERNAME").unwrap_or_default();
        match std::env::var("USERDOMAIN") {
            Ok(domain) if !domain.is_empty() => format!("{domain}\\{name}"),
            _ => name,
        }
    }

    /// An argument as Windows splits a command line: quoted, its quotes escaped.
    fn quoted(argument: &str) -> String {
        format!("\"{}\"", argument.replace('"', "\\\""))
    }

    pub async fn add(data: &Path, executable: &Path, arguments: &[String]) -> anyhow::Result<()> {
        let user = xml(&user());
        let arguments = arguments
            .iter()
            .map(|argument| quoted(argument))
            .collect::<Vec<_>>()
            .join(" ");
        let text = format!(
            r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Runs the Conservation.tv agent while you're logged in, until it's turned off in the app.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{}</Command>
      <Arguments>{}</Arguments>
    </Exec>
  </Actions>
</Task>
"#,
            xml(&executable.to_string_lossy()),
            xml(&arguments),
        );
        // schtasks reads a task's XML as UTF-16, with its byte order mark.
        let mut bytes = vec![0xFF, 0xFE];
        bytes.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
        let file = data.join("service-task.xml");
        std::fs::write(&file, bytes)
            .with_context(|| format!("{} can't be written", file.display()))?;
        let created = command(
            "schtasks",
            &[
                "/Create",
                "/TN",
                TASK,
                "/XML",
                &file.to_string_lossy(),
                "/F",
            ],
        )
        .await;
        let _ = std::fs::remove_file(&file);
        created?;
        command("schtasks", &["/Run", "/TN", TASK]).await
    }

    pub async fn remove(data: &Path) -> anyhow::Result<()> {
        // Asked to stop, it ends on purpose, which the task doesn't restart.
        if control::request_stop(data).await.is_ok() {
            let deadline = Instant::now() + STOP_WAIT;
            while control::connect(data).await.is_ok() && Instant::now() < deadline {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
            if control::connect(data).await.is_ok() {
                let _ = command("schtasks", &["/End", "/TN", TASK]).await;
            }
        }
        let deleted = command("schtasks", &["/Delete", "/TN", TASK, "/F"]).await;
        // A task that isn't there is deleted already.
        if deleted.is_err() && command("schtasks", &["/Query", "/TN", TASK]).await.is_err() {
            return Ok(());
        }
        deleted.context("The scheduled task can't be deleted")
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
mod os {
    use std::path::Path;

    pub async fn add(
        _data: &Path,
        _executable: &Path,
        _arguments: &[String],
    ) -> anyhow::Result<()> {
        anyhow::bail!("Running as a service isn't supported on this OS")
    }

    pub async fn remove(_data: &Path) -> anyhow::Result<()> {
        anyhow::bail!("Running as a service isn't supported on this OS")
    }
}

/// The service's control socket.
mod control {
    use std::path::Path;

    #[cfg(unix)]
    pub use unix::*;
    #[cfg(windows)]
    pub use windows::*;

    /// Ask the service to stop.
    #[allow(dead_code)]
    pub async fn request_stop(data: &Path) -> anyhow::Result<()> {
        use tokio::io::AsyncWriteExt as _;
        let mut stream = connect(data).await?;
        stream.write_all(b"stop\n").await?;
        stream.flush().await?;
        Ok(())
    }

    #[cfg(unix)]
    mod unix {
        use std::path::{Path, PathBuf};

        use anyhow::Context as _;
        use tokio::net::{UnixListener, UnixStream};

        fn path(data: &Path) -> PathBuf {
            data.join("service.sock")
        }

        pub type Stream = UnixStream;

        pub struct Listener(UnixListener, PathBuf);

        /// Listen, unless another service already does.
        pub async fn bind(data: &Path) -> anyhow::Result<Option<Listener>> {
            let path = path(data);
            if UnixStream::connect(&path).await.is_ok() {
                return Ok(None);
            }
            // One left by a service that didn't get to remove it.
            let _ = std::fs::remove_file(&path);
            std::fs::create_dir_all(data)?;
            let listener = UnixListener::bind(&path)
                .with_context(|| format!("{} can't be listened on", path.display()))?;
            {
                use std::os::unix::fs::PermissionsExt as _;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
            }
            Ok(Some(Listener(listener, path)))
        }

        impl Listener {
            pub async fn accept(&mut self) -> std::io::Result<Stream> {
                self.0.accept().await.map(|(stream, _)| stream)
            }
        }

        impl Drop for Listener {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.1);
            }
        }

        pub async fn connect(data: &Path) -> std::io::Result<Stream> {
            UnixStream::connect(path(data)).await
        }
    }

    #[cfg(windows)]
    mod windows {
        use std::path::Path;
        use std::time::Duration;

        use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions};

        /// The pipe: the person's own, as the service is.
        fn name() -> String {
            let user = std::env::var("USERNAME").unwrap_or_default();
            format!(r"\\.\pipe\{}.{user}", super::super::LABEL)
        }

        /// A stream both ways: the server's end, or the client's.
        pub trait Duplex: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin {}
        impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin> Duplex for T {}

        pub type Stream = Box<dyn Duplex>;

        pub struct Listener(NamedPipeServer);

        /// Listen, unless another service already does: the first instance of the pipe is the service's.
        pub async fn bind(_data: &Path) -> anyhow::Result<Option<Listener>> {
            match ServerOptions::new()
                .first_pipe_instance(true)
                .create(name())
            {
                Ok(server) => Ok(Some(Listener(server))),
                Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => Ok(None),
                Err(error) => Err(error.into()),
            }
        }

        impl Listener {
            pub async fn accept(&mut self) -> std::io::Result<Stream> {
                self.0.connect().await?;
                let next = ServerOptions::new().create(name())?;
                let connected = std::mem::replace(&mut self.0, next);
                Ok(Box::new(connected))
            }
        }

        pub async fn connect(_data: &Path) -> std::io::Result<Stream> {
            // ERROR_PIPE_BUSY: every instance is taken for now.
            const BUSY: i32 = 231;
            for _ in 0..20 {
                match ClientOptions::new().open(name()) {
                    Ok(client) => return Ok(Box::new(client)),
                    Err(error) if error.raw_os_error() == Some(BUSY) => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    Err(error) => return Err(error),
                }
            }
            Err(std::io::Error::other("The service's pipe stays busy"))
        }
    }
}

/// The service: `<exe> service --data <dir> --logs <dir>`. It ends successfully when another service already runs,
/// when the app isn't set up, and when it is stopped. On Windows, where nothing restarts it when it fails, it serves
/// again after a failure or a panic, a little later.
pub fn run(arguments: impl Iterator<Item = String>) -> ExitCode {
    let mut data = None;
    let mut logs = None;
    let mut arguments = arguments;
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--data" => data = arguments.next().map(PathBuf::from),
            "--logs" => logs = arguments.next().map(PathBuf::from),
            _ => {}
        }
    }
    let (Some(data), Some(logs)) = (data, logs) else {
        eprintln!("Usage: {ARGUMENT} --data <directory> --logs <directory>");
        return ExitCode::FAILURE;
    };
    let host = match crate::init_logging(&logs.join(LOG_FILE)) {
        Ok(host) => host,
        Err(error) => {
            eprintln!("The service's log can't be opened: {error:#}");
            return ExitCode::FAILURE;
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            tracing::error!(%error, "The service can't start its runtime");
            return ExitCode::FAILURE;
        }
    };
    runtime.block_on(supervise(host, data))
}

/// Serve, on Windows again after each failure; elsewhere the OS's manager restarts it.
async fn supervise(host: ctv_agent::Host, data: PathBuf) -> ExitCode {
    loop {
        // A panic in serving is its task's, so it's a failure like any other here.
        let result = tokio::spawn(serve(host.clone(), data.clone())).await;
        let error = match result {
            Ok(Ok(())) => return ExitCode::SUCCESS,
            Ok(Err(error)) => format!("{error:#}"),
            Err(panic) => format!("it panicked: {panic}"),
        };
        tracing::error!(%error, "The service failed");
        if !cfg!(windows) {
            return ExitCode::FAILURE;
        }
        tokio::time::sleep(RETRY_START).await;
    }
}

async fn serve(host: ctv_agent::Host, data: PathBuf) -> anyhow::Result<()> {
    let Some(mut listener) = control::bind(&data).await? else {
        tracing::info!("The service is already running");
        return Ok(());
    };
    let store = Store::new(data);
    if store.settings().is_none() {
        tracing::info!("The app isn't set up: the service has nothing to run");
        return Ok(());
    }
    tracing::info!(version = env!("CARGO_PKG_VERSION"), "The service started");
    let runner = Runner::new(host, store, None, || {});
    let stop = CancellationToken::new();

    let snapshots = runner.subscribe();
    let stopping = stop.clone();
    let accepting = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok(stream) => {
                    tokio::spawn(answer(stream, snapshots.clone(), stopping.clone()));
                }
                Err(error) => {
                    tracing::warn!(%error, "The control socket can't accept");
                    tokio::time::sleep(RECONNECT).await;
                }
            }
        }
    });
    listen_for_signals(stop.clone());

    // Started, retried while it fails, until it is stopped. A start under way is let settle, so what it started is
    // stopped.
    while !runner.start().await {
        tokio::select! {
            () = tokio::time::sleep(RETRY_START) => {}
            () = stop.cancelled() => break,
        }
    }
    stop.cancelled().await;
    tracing::info!("The service is stopping");
    runner.stop().await;
    ctv_agent::stop_processes().await;
    accepting.abort();
    // The listener goes with its task: on Unix, its socket file too.
    let _ = accepting.await;
    tracing::info!("The service stopped");
    Ok(())
}

/// One connection to the control socket: each snapshot, and a `stop` line.
async fn answer(
    stream: control::Stream,
    mut snapshots: watch::Receiver<Snapshot>,
    stop: CancellationToken,
) {
    let (read, mut write) = tokio::io::split(stream);
    let mut lines = BufReader::new(read).lines();
    loop {
        let line = {
            let snapshot = snapshots.borrow_and_update().clone();
            match serde_json::to_string(&snapshot) {
                Ok(line) => line,
                Err(_) => return,
            }
        };
        if write
            .write_all(format!("{line}\n").as_bytes())
            .await
            .is_err()
            || write.flush().await.is_err()
        {
            return;
        }
        tokio::select! {
            changed = snapshots.changed() => if changed.is_err() { return },
            read = lines.next_line() => match read {
                Ok(Some(line)) if line.trim() == "stop" => {
                    tracing::info!("Asked to stop");
                    stop.cancel();
                    return;
                }
                Ok(Some(_)) => {}
                _ => return,
            },
        }
    }
}

/// SIGTERM and SIGINT stop the service; on Windows, Ctrl-C.
fn listen_for_signals(stop: CancellationToken) {
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            let (Ok(mut terminate), Ok(mut interrupt)) = (
                signal(SignalKind::terminate()),
                signal(SignalKind::interrupt()),
            ) else {
                tracing::warn!("Signals can't be listened for");
                return;
            };
            let name = tokio::select! {
                _ = terminate.recv() => "SIGTERM",
                _ = interrupt.recv() => "SIGINT",
            };
            tracing::info!(signal = name, "Stopping on a signal");
        }
        #[cfg(not(unix))]
        {
            if tokio::signal::ctrl_c().await.is_err() {
                return;
            }
        }
        stop.cancel();
    });
}

/// The window's app following the service: its latest snapshot, while it answers.
#[derive(Default)]
pub struct Follower {
    inner: Mutex<Following>,
}

#[derive(Default)]
struct Following {
    /// Following, until cancelled.
    cancel: Option<CancellationToken>,
    snapshot: Option<Snapshot>,
    /// Since when it hasn't answered.
    silent_since: Option<Instant>,
}

impl Follower {
    /// Whether the service is being followed.
    pub fn following(&self) -> bool {
        self.inner.lock().cancel.is_some()
    }

    /// The service's agent at a glance: loading while it hasn't answered for a while yet, then failing.
    pub fn snapshot(&self) -> Snapshot {
        let inner = self.inner.lock();
        if let Some(snapshot) = &inner.snapshot {
            return snapshot.clone();
        }
        let silent = inner
            .silent_since
            .is_some_and(|since| since.elapsed() > ANSWER_WAIT);
        Snapshot {
            status: if silent {
                Status::Failing
            } else {
                Status::Loading
            },
            detail: silent
                .then(|| "The service isn't running: see service.log in the log folder".to_owned()),
            obs: false,
        }
    }

    /// Follow the service in `data`, calling `changed` on each change, until [`Self::stop`].
    pub fn start(self: &Arc<Self>, data: PathBuf, changed: impl Fn() + Send + Sync + 'static) {
        let cancel = CancellationToken::new();
        {
            let mut inner = self.inner.lock();
            if let Some(previous) = inner.cancel.replace(cancel.clone()) {
                previous.cancel();
            }
            inner.snapshot = None;
            inner.silent_since = Some(Instant::now());
        }
        let follower = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                () = follower.follow(&data, &changed) => {}
                () = cancel.cancelled() => {}
            }
        });
    }

    /// Stop following.
    pub fn stop(&self) {
        let mut inner = self.inner.lock();
        if let Some(cancel) = inner.cancel.take() {
            cancel.cancel();
        }
        inner.snapshot = None;
        inner.silent_since = None;
    }

    async fn follow(&self, data: &Path, changed: &(impl Fn() + Send + Sync)) {
        let mut told_silent = false;
        loop {
            if let Ok(stream) = control::connect(data).await {
                told_silent = false;
                let mut lines = BufReader::new(stream).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    match serde_json::from_str::<Snapshot>(&line) {
                        Ok(snapshot) => {
                            {
                                let mut inner = self.inner.lock();
                                inner.snapshot = Some(snapshot);
                                inner.silent_since = None;
                            }
                            changed();
                        }
                        Err(error) => {
                            tracing::warn!(%error, "The service said what isn't a snapshot")
                        }
                    }
                }
                {
                    let mut inner = self.inner.lock();
                    inner.snapshot = None;
                    inner.silent_since = Some(Instant::now());
                }
                changed();
            }
            tokio::time::sleep(RECONNECT).await;
            // Tell the window once it has been silent long enough to say so.
            let silent = self
                .inner
                .lock()
                .silent_since
                .is_some_and(|since| since.elapsed() > ANSWER_WAIT);
            if silent && !told_silent {
                told_silent = true;
                changed();
            }
        }
    }
}
