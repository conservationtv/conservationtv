//! The conservation.tv agent as a desktop app: one small window over one agent, run in process (the `ctv-agent` lib)
//! while the app is open, and stopped gracefully when it quits; or, once the person asks, run as a service, from login
//! until they turn it off, whether or not the app is open (service.rs). The app then follows the service's agent
//! rather than running its own.
//!
//! The window shows as little as it can, in the studio web app's look (src/): signed out, a "Log in" button; while
//! setting up, the device code and a choice of organisation and network where there is more than one; set up, the
//! agent's name, its status, the port and password to set OBS's WebSocket server to while OBS draws an output, a button
//! to its page in the studio, and one to run it as a service or stop doing so. Everything else is in the app's menu
//! (menu.rs).
//!
//! Setting up signs in to the studio with a device code, as the `ctv` CLI does (signin.rs), and always makes a new
//! agent for this computer. Its settings and secrets are kept as store.rs says, and its logs go to a file in the OS's
//! log folder for the app.
//!
//! On macOS closing the window keeps the app, and its agent, running until it is quit; elsewhere closing it quits.
//! SIGTERM and SIGINT quit it as quitting does.

// No console window on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod menu;
mod runner;
mod service;
mod setup;
mod signin;
mod store;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use ctv_agent::DEFAULT_LOG_FILTER;
use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter as _, Manager as _, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::{DialogExt as _, MessageDialogKind};
use tauri_plugin_opener::OpenerExt as _;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::Layer as _;
use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;

use runner::{Runner, Snapshot, Status};
use service::Follower;
use setup::{Setup, Step};
use signin::Choice;
use store::{Environment, OBS_PORT, Store};

const LOG_FILE: &str = "agent.log";
/// A log file past this size is started afresh when the app starts.
const LOG_FILE_LIMIT: u64 = 20 * 1024 * 1024;

/// The app's state, which commands and the menu reach.
pub struct App {
    /// The agent run in process, unless the service runs it.
    runner: Arc<Runner>,
    /// The service's agent, followed while the service is installed.
    service: Arc<Follower>,
    data: PathBuf,
    log_file: PathBuf,
    http: reqwest::Client,
    /// Setting up, while it is under way.
    setup: Mutex<Setup>,
    menu: menu::Items,
}

impl App {
    fn store(&self) -> &Store {
        self.runner.store()
    }

    fn logs(&self) -> PathBuf {
        self.log_file
            .parent()
            .map_or_else(PathBuf::new, std::path::Path::to_path_buf)
    }

    /// The agent at a glance: the service's, while it is followed, or the one in process.
    fn snapshot(&self) -> Snapshot {
        if self.service.following() {
            self.service.snapshot()
        } else {
            self.runner.snapshot()
        }
    }
}

/// Every command's error is shown in the window as text.
type Result<T> = std::result::Result<T, String>;

fn message(error: anyhow::Error) -> String {
    format!("{error:#}")
}

fn main() {
    // MediaMTX runs this executable as its hold launcher (`<exe> mediamtx-hold ...`), as it runs `ctv-agent`.
    if let Some(code) = ctv_agent::prelude() {
        std::process::exit(if code == std::process::ExitCode::SUCCESS {
            0
        } else {
            1
        });
    }
    // The service: the agent, with no window (service.rs).
    let mut arguments = std::env::args().skip(1);
    if arguments.next().as_deref() == Some(service::ARGUMENT) {
        let code = service::run(arguments);
        std::process::exit(if code == std::process::ExitCode::SUCCESS {
            0
        } else {
            1
        });
    }

    let app = tauri::Builder::default()
        // First, so a second launch only shows this one's window.
        .plugin(tauri_plugin_single_instance::init(|app, _arguments, _cwd| {
            show_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let data = app.path().app_data_dir()?;
            let logs = app.path().app_log_dir()?;
            let log_file = logs.join(LOG_FILE);
            let host = init_logging(&log_file)?;
            tracing::info!(version = env!("CARGO_PKG_VERSION"), data = %data.display(), "The app started");
            let changes = handle.clone();
            let runner = Runner::new(host, Store::new(data.clone()), move || changed(&changes));
            let (bar, items) = menu::build(&handle)?;
            app.set_menu(bar)?;
            app.manage(App {
                runner: runner.clone(),
                service: Arc::new(Follower::default()),
                data: data.clone(),
                log_file,
                http: reqwest::Client::new(),
                setup: Mutex::new(Setup::default()),
                menu: items,
            });
            menu::refresh(&handle);
            listen_for_signals(&handle);
            tauri::async_runtime::spawn(async move { begin(&handle, &runner, &data).await });
            Ok(())
        })
        .on_menu_event(menu::on_event)
        .on_window_event(|window, event| {
            // macOS keeps an app, and so its agent, running with no window, until it is quit.
            if cfg!(target_os = "macos")
                && window.label() == "main"
                && let WindowEvent::CloseRequested { api, .. } = event
            {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            view,
            sign_in,
            cancel_sign_in,
            choose,
            open_studio,
            run_as_service,
            stop_service,
        ])
        .build(tauri::generate_context!())
        .expect("the app builds");

    app.run(|app, event| match event {
        // Quitting, from the menu or by closing the last window where that quits: stop the agent first.
        RunEvent::ExitRequested { api, .. } if !STOPPED.load(Ordering::SeqCst) => {
            api.prevent_exit();
            quit(app);
        }
        // Exiting without asking first: the agent is stopped as quitting would, before the process ends.
        RunEvent::Exit if !STOPPED.swap(true, Ordering::SeqCst) => {
            let state = app.state::<App>();
            tauri::async_runtime::block_on(async {
                state.runner.stop().await;
                ctv_agent::stop_processes().await;
            });
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_window(app),
        _ => {}
    });
}

/// Run the agent: follow the service when it is installed, installing it again first when it was installed from
/// another build of the app; otherwise in process.
async fn begin(app: &AppHandle, runner: &Arc<Runner>, data: &std::path::Path) {
    if !service::installed(data) {
        runner.start().await;
        return;
    }
    let state = app.state::<App>();
    if state.store().settings().is_none() {
        // Set up no more: nothing for the service to run.
        if let Err(error) = service::uninstall(data).await {
            tracing::warn!(error = %format!("{error:#}"), "The service can't be uninstalled");
        }
        changed(app);
        return;
    }
    follow_service(app);
    if !service::current(data) {
        tracing::info!("Installing the service again, from this build of the app");
        if let Err(error) = service::install(data, &state.logs()).await {
            tracing::error!(error = %format!("{error:#}"), "The service can't be installed again");
        }
    }
}

fn follow_service(app: &AppHandle) {
    let state = app.state::<App>();
    let handle = app.clone();
    state
        .service
        .start(state.data.clone(), move || changed(&handle));
    changed(app);
}

/// Tell the person what failed, in a dialog.
fn alert(app: &AppHandle, title: &str, error: &anyhow::Error) {
    app.dialog()
        .message(format!("{error:#}"))
        .title(title)
        .kind(MessageDialogKind::Error)
        .show(|_| {});
}

/// Something the window shows has changed: it asks for the view again, and the menu follows.
fn changed(app: &AppHandle) {
    let _ = app.emit("changed", ());
    menu::refresh(app);
}

/// Set when quitting has stopped the agent, and the app may exit.
static STOPPED: AtomicBool = AtomicBool::new(false);
static QUITTING: AtomicBool = AtomicBool::new(false);

/// Stop the agent gracefully, sign out a sign-in under way, then exit. Once, however often it is asked.
fn quit(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tracing::info!("Quitting");
        let state = app.state::<App>();
        setup::abandon(&state).await;
        state.runner.stop().await;
        // Whatever an agent that failed to start left, if any.
        ctv_agent::stop_processes().await;
        STOPPED.store(true, Ordering::SeqCst);
        app.exit(0);
    });
}

/// SIGTERM and SIGINT quit as quitting does.
fn listen_for_signals(app: &AppHandle) {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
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
            tracing::info!(signal = name, "Quitting on a signal");
            quit(&app);
        });
    }
    #[cfg(not(unix))]
    {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if tokio::signal::ctrl_c().await.is_ok() {
                quit(&app);
            }
        });
    }
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn filter() -> EnvFilter {
    EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(DEFAULT_LOG_FILTER))
}

/// The app's and the agent's logs: one JSON object a line to the log file, as the bin writes them to the console, and
/// every line to the agent's log tail, whose warnings and errors go to the studio while an agent runs.
pub(crate) fn init_logging(log_file: &std::path::Path) -> anyhow::Result<ctv_agent::Host> {
    if let Some(directory) = log_file.parent() {
        std::fs::create_dir_all(directory)?;
    }
    let large = std::fs::metadata(log_file).is_ok_and(|file| file.len() > LOG_FILE_LIMIT);
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(!large)
        .write(true)
        .truncate(large)
        .open(log_file)?;
    let (host, reporting) = ctv_agent::Host::new();
    let file = tracing_subscriber::fmt::layer()
        .json()
        .flatten_event(true)
        .with_ansi(false)
        .with_writer(std::sync::Mutex::new(file))
        .with_filter(filter());
    // Development's terminal too.
    let console = cfg!(debug_assertions).then(|| {
        tracing_subscriber::fmt::layer()
            .with_writer(std::io::stderr)
            .with_filter(filter())
    });
    tracing_subscriber::registry()
        .with(reporting.with_filter(filter()))
        .with(file)
        .with(console)
        .init();
    Ok(host)
}

/// What the window shows: one screen, each the logo, one line and one button.
#[derive(Serialize)]
#[serde(tag = "screen", rename_all = "camelCase")]
enum View {
    /// Not set up: "Log in", and why the last attempt failed.
    SignedOut {
        /// The environment, when it isn't prod.
        environment: Option<&'static str>,
        error: Option<String>,
    },
    /// The device code to confirm in the browser.
    Code {
        code: String,
        environment: Option<&'static str>,
    },
    /// A step of setting up under way.
    Working { text: String },
    /// An organisation or a network to choose.
    Choose {
        prompt: String,
        options: Vec<Choice>,
    },
    /// Set up: the agent, what to set OBS's WebSocket server to while OBS draws an output, and whether it runs as a
    /// service.
    Agent {
        name: String,
        status: Status,
        /// The first error, when failing.
        detail: Option<String>,
        obs: Option<Obs>,
        service: bool,
    },
}

/// The port and password to type into OBS's WebSocket server settings: those the agent connects with, and reports to
/// the studio for the output's page.
#[derive(Serialize)]
struct Obs {
    port: u16,
    password: String,
}

/// The environment, as the window names it: nothing for prod.
fn environment_hint(environment: Environment) -> Option<&'static str> {
    (environment != Environment::Prod).then(|| environment.label())
}

#[tauri::command]
fn view(app: State<App>) -> View {
    let environment = environment_hint(app.store().environment());
    let setup = app.setup.lock();
    match &setup.step {
        Some(Step::Code(code)) => View::Code {
            code: code.clone(),
            environment,
        },
        Some(Step::Working(text)) => View::Working { text: text.clone() },
        Some(Step::Choose {
            prompt, options, ..
        }) => View::Choose {
            prompt: prompt.clone(),
            options: options.clone(),
        },
        None => match app.store().settings() {
            Some(settings) => {
                let Snapshot {
                    status,
                    detail,
                    obs,
                } = app.snapshot();
                let obs = if obs {
                    match app.store().obs_password(&settings.id) {
                        Ok(password) => Some(Obs {
                            port: OBS_PORT,
                            password,
                        }),
                        Err(error) => {
                            tracing::warn!(error = %format!("{error:#}"), "OBS's password can't be read");
                            None
                        }
                    }
                } else {
                    None
                };
                View::Agent {
                    name: settings.name,
                    status,
                    detail,
                    obs,
                    service: app.service.following(),
                }
            }
            None => View::SignedOut {
                environment,
                error: setup.error.clone(),
            },
        },
    }
}

/// Set this computer up as a new agent: signs in to the environment the menu has chosen, in the browser.
#[tauri::command]
fn sign_in(handle: AppHandle) {
    setup::start(&handle);
}

#[tauri::command]
async fn cancel_sign_in(handle: AppHandle, app: State<'_, App>) -> Result<()> {
    setup::abandon(&app).await;
    changed(&handle);
    Ok(())
}

/// The organisation or network chosen.
#[tauri::command]
fn choose(app: State<App>, id: String) -> Result<()> {
    setup::answer(&app, id).map_err(message)
}

/// Open the agent's page in the studio web app.
#[tauri::command]
fn open_studio(handle: AppHandle, app: State<App>) -> Result<()> {
    let settings = app.store().settings().ok_or("The app is not set up")?;
    let web = settings
        .web_url
        .clone()
        .or_else(|| {
            Environment::of_api(&settings.api_url)
                .map(|environment| environment.web_url().to_owned())
        })
        .ok_or("The studio's web app isn't known for this connector")?;
    let page = format!(
        "{}/organisations/{}/agents/{}",
        web.trim_end_matches('/'),
        settings.organisation_id,
        settings.id
    );
    handle
        .opener()
        .open_url(page, None::<&str>)
        .map_err(|error| error.to_string())
}

/// Run the agent as a service from now on: the agent in process stops, and the service's starts in its place.
#[tauri::command]
async fn run_as_service(handle: AppHandle, app: State<'_, App>) -> Result<()> {
    if app.store().settings().is_none() || app.service.following() {
        return Ok(());
    }
    app.runner.stop().await;
    ctv_agent::stop_processes().await;
    match service::install(&app.data, &app.logs()).await {
        Ok(()) => follow_service(&handle),
        Err(error) => {
            tracing::error!(error = %format!("{error:#}"), "The service can't be installed");
            alert(&handle, "The connector can't run as a service", &error);
            app.runner.start().await;
        }
    }
    Ok(())
}

/// Stop running the agent as a service: the service stops and is uninstalled, and the agent runs in process again.
#[tauri::command]
async fn stop_service(handle: AppHandle, app: State<'_, App>) -> Result<()> {
    if !app.service.following() {
        return Ok(());
    }
    if let Err(error) = service::uninstall(&app.data).await {
        tracing::error!(error = %format!("{error:#}"), "The service can't be uninstalled");
        alert(&handle, "The service can't be stopped", &error);
        return Ok(());
    }
    app.service.stop();
    changed(&handle);
    app.runner.start().await;
    Ok(())
}
