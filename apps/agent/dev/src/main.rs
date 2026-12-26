//! Development only: the agent app (ctv-agent-app) with its UI in a browser rather than a window. `pnpm dev`
//! (tools/dev) builds and runs this, and Vite serves the UI, passing its requests on (apps/agent/desktop's
//! vite.config.ts and src/browser.ts).
//!
//! It runs the agent of the environment's `AGENT_SECRET_KEY`, as `ctv-agent` does (apps/agent/runner's `.env`), or with
//! none, one set up by logging in to the local studio, as the desktop app is, kept in `data/app`.
//!
//! - `GET /api/view`: what the UI shows;
//! - `GET /api/events`: a server-sent event each time that has changed, for each page to open, and every half second;
//! - `POST /api/commands/<name>`: the desktop app's commands, their arguments as JSON.
//!
//! The view has OBS's password, and the commands act as the person: so it listens on loopback only, answers only to a
//! loopback name, which a site pointing its own name here doesn't have, and takes a command only as JSON, which a
//! browser won't send for another site.

use std::convert::Infallible;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context as _;
use axum::extract::{Path, Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, Sse};
use axum::response::{IntoResponse as _, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use clap::Parser;
use ctv_agent::{DEFAULT_LOG_FILTER, Host};
use ctv_agent_app::store::{Environment, Store};
use ctv_agent_app::view::View;
use ctv_agent_app::{App, Shell, setup};
use futures_util::{Stream, StreamExt as _};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use tokio_stream::wrappers::{BroadcastStream, IntervalStream};
use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;
use tracing_subscriber::{EnvFilter, Layer as _};

/// How long after the agent failed to start it is tried again: the studio may be starting too.
const RETRY_START: Duration = Duration::from_secs(5);

/// How often a page is told the server is there. It takes three silences for an end (browser.ts).
const HERE: Duration = Duration::from_millis(500);

#[derive(Parser)]
struct Args {
    /// A file of environment variables to read first, if it is there; variables already set win.
    #[arg(long)]
    env_file: Option<PathBuf>,
    /// The port to serve on.
    #[arg(long, default_value_t = 6429)]
    port: u16,
}

/// What the UI is told.
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Told {
    Changed,
    Open {
        url: String,
    },
    /// Nothing, but that the server is still there: Vite keeps a page's connection open when the server's ends.
    Here,
}

/// The browser, as what shows the app's UI.
struct Browser(broadcast::Sender<Told>);

impl Shell for Browser {
    fn changed(&self) {
        // No one listens while no page is open.
        let _ = self.0.send(Told::Changed);
    }

    fn open(&self, url: &str) -> anyhow::Result<()> {
        let url = url.to_owned();
        if self.0.send(Told::Open { url }).is_err() {
            anyhow::bail!("No page is open");
        }
        Ok(())
    }
}

#[derive(Clone)]
struct Serving {
    app: Arc<App>,
    told: broadcast::Sender<Told>,
}

fn main() -> ExitCode {
    if let Some(code) = ctv_agent::prelude() {
        return code;
    }
    let args = Args::parse();
    if let Some(file) = args.env_file.as_ref().filter(|file| file.exists())
        && let Err(error) = dotenvy::from_path(file)
    {
        eprintln!("{} can't be read: {error}", file.display());
        return ExitCode::FAILURE;
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("a Tokio runtime starts");
    match runtime.block_on(run(args.port)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(error = %format!("{error:#}"), "The development server failed");
            ExitCode::FAILURE
        }
    }
}

fn filter() -> EnvFilter {
    EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(DEFAULT_LOG_FILTER))
}

async fn run(port: u16) -> anyhow::Result<()> {
    let (host, reporting) = Host::new();
    let console = tracing_subscriber::fmt::layer()
        .with_ansi(false)
        .with_filter(filter());
    tracing_subscriber::registry()
        .with(reporting.with_filter(filter()))
        .with(console)
        .init();

    let (told, _) = broadcast::channel(64);
    let app = open_app(host, Arc::new(Browser(told.clone())))?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .with_context(|| format!("Port {port} can't be listened on"))?;
    let serving = Serving {
        app: app.clone(),
        told,
    };
    tracing::info!(port, "Serving the agent app");

    let served = tokio::select! {
        served = axum::serve(listener, router(serving)) => served.context("Serving ended"),
        never = keep_started(&app) => match never {},
        () = stop_signal() => Ok(()),
    };
    tracing::info!("Stopping");
    setup::abandon(&app).await;
    app.runner.stop().await;
    ctv_agent::stop_processes().await;
    served
}

/// The app, as the agent the environment gives, or set up by logging in to the local studio.
fn open_app(host: Host, browser: Arc<Browser>) -> anyhow::Result<Arc<App>> {
    let data = PathBuf::from(
        std::env::var_os("AGENT_DATA_DIR")
            .filter(|directory| !directory.is_empty())
            .unwrap_or_else(|| "data".into()),
    );
    let store = Store::new(std::path::absolute(data)?.join("app"));
    if std::env::var_os("AGENT_SECRET_KEY").is_some_and(|key| !key.is_empty()) {
        let given = ctv_agent::config::from_env().context("The environment is invalid")?;
        return Ok(App::given(host, store, given.agent, browser));
    }
    store.set_environment(Environment::Local)?;
    Ok(App::new(host, store, browser))
}

/// Starts the agent once there is one, and again while it fails to. Setting up starts it itself.
async fn keep_started(app: &App) -> Infallible {
    loop {
        if app.is_set_up() {
            app.runner.start().await;
        }
        tokio::time::sleep(RETRY_START).await;
    }
}

async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate()).expect("SIGTERM can be listened for");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

fn router(serving: Serving) -> Router {
    Router::new()
        .route("/api/view", get(view))
        .route("/api/events", get(events))
        .route("/api/commands/{name}", post(command))
        .layer(middleware::from_fn(loopback_only))
        .with_state(serving)
}

/// Refuses a request made to any name but this machine's own.
async fn loopback_only(request: Request, next: Next) -> Response {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .map(|host| host.rsplit_once(':').map_or(host, |(name, _)| name));
    if matches!(host, Some("localhost" | "127.0.0.1")) {
        next.run(request).await
    } else {
        StatusCode::FORBIDDEN.into_response()
    }
}

async fn view(State(serving): State<Serving>) -> Json<View> {
    Json(serving.app.view(serving.app.runner.snapshot(), false))
}

async fn events(
    State(serving): State<Serving>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    // Having missed some is a change too.
    let told =
        BroadcastStream::new(serving.told.subscribe()).map(|told| told.unwrap_or(Told::Changed));
    let here = IntervalStream::new(tokio::time::interval(HERE)).map(|_| Told::Here);
    Sse::new(futures_util::stream::select(told, here).map(|told| {
        Ok(Event::default()
            .json_data(told)
            .expect("what the UI is told is JSON"))
    }))
}

/// The arguments of the desktop app's commands.
#[derive(Deserialize)]
struct Arguments {
    id: Option<String>,
}

async fn command(
    State(serving): State<Serving>,
    Path(name): Path<String>,
    Json(arguments): Json<Arguments>,
) -> Result<StatusCode, (StatusCode, String)> {
    let Serving { app, told } = &serving;
    let done = match name.as_str() {
        "sign_in" => {
            setup::start(app);
            Ok(())
        }
        "cancel_sign_in" => {
            setup::abandon(app).await;
            let _ = told.send(Told::Changed);
            Ok(())
        }
        "choose" => {
            setup::answer(app, arguments.id.unwrap_or_default()).map_err(|error| error.to_string())
        }
        "open_studio" => app.studio_page().map_err(str::to_owned).map(|url| {
            let _ = told.send(Told::Open { url });
        }),
        "run_as_service" | "stop_service" => {
            Err("Only the desktop app runs as a service: not this development build".to_owned())
        }
        _ => return Err((StatusCode::NOT_FOUND, format!("There is no command {name}"))),
    };
    done.map(|()| StatusCode::NO_CONTENT)
        .map_err(|error| (StatusCode::CONFLICT, error))
}
