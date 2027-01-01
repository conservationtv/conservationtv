//! The conservation.tv agent: one binary that runs every key of the system the studio configures (docs/rust-agent.md).
//!
//! ```sh
//! cargo run -p ctv-agent -- --env-file apps/agent/runner/.env
//! ```
//!
//! It reads the same environment as the TypeScript runner (config.rs). Every log line is one JSON object, info and below
//! on stdout and warnings and errors on stderr; `RUST_LOG` filters them. Every line is also kept for peers to read and
//! follow over the agent API, and the agent's warnings and errors go to the studio API with its events while it runs.
//!
//! A signal stops the agent once; a second signal, or the shutdown delay running out, exits at once.
//!
//! Run as `ctv-agent mediamtx-hold <port> <secret>`, it is MediaMTX's hold launcher (`ctv_mediamtx::hold`) instead, and
//! as `ctv-agent seed <lite|publisher|heavy> <directory>` it fills a binary cache for the image (seed.rs).

use std::path::PathBuf;
use std::process::ExitCode;

use clap::Parser;
use ctv_agent::{DEFAULT_LOG_FILTER, Host, config};
use tracing::Level;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::Layer as _;
use tracing_subscriber::fmt::writer::MakeWriterExt as _;
use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;

/// The conservation.tv agent.
#[derive(Parser)]
#[command(version, about)]
struct Args {
    /// A file of environment variables to read first; variables already set win.
    #[arg(long)]
    env_file: Option<PathBuf>,
}

fn filter() -> EnvFilter {
    EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(DEFAULT_LOG_FILTER))
}

fn main() -> ExitCode {
    if let Some(code) = ctv_agent::prelude() {
        return code;
    }
    let args = Args::parse();
    if let Some(file) = &args.env_file
        && let Err(error) = dotenvy::from_path(file)
    {
        eprintln!("{} can't be read: {error}", file.display());
        return ExitCode::FAILURE;
    }

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("a Tokio runtime starts");
    runtime.block_on(run())
}

async fn run() -> ExitCode {
    let (host, reporting) = Host::new();
    let console = tracing_subscriber::fmt::layer()
        .json()
        .flatten_event(true)
        .with_writer(
            std::io::stderr
                .with_max_level(Level::WARN)
                .or_else(std::io::stdout),
        )
        .with_filter(filter());
    tracing_subscriber::registry()
        .with(reporting.with_filter(filter()))
        .with(console)
        .init();

    let environment = match config::from_env() {
        Ok(environment) => environment,
        Err(error) => {
            tracing::error!(error = %format!("{error:#}"), "The environment is invalid");
            return ExitCode::FAILURE;
        }
    };
    let shutdown_delay = environment.shutdown_delay;

    let started = tokio::select! {
        started = host.start(environment.agent) => started,
        signal = shutdown_signal() => {
            tracing::info!(signal, "Stopping before the connector started");
            ctv_agent::stop_processes().await;
            return ExitCode::SUCCESS;
        }
    };
    let agent = match started {
        Ok(agent) => agent,
        Err(error) => {
            tracing::error!(error = %format!("{error:#}"), "The connector could not start");
            return ExitCode::FAILURE;
        }
    };

    let signal = shutdown_signal().await;
    tracing::info!(signal, "Stopping");
    let code = tokio::select! {
        () = agent.stop() => ExitCode::SUCCESS,
        () = tokio::time::sleep(shutdown_delay) => {
            tracing::warn!(seconds = shutdown_delay.as_secs_f64(), "The connector did not stop in time");
            ExitCode::FAILURE
        }
        signal = shutdown_signal() => {
            tracing::warn!(signal, "Stopping at once");
            ExitCode::FAILURE
        }
    };
    // Whatever a runtime didn't get to stop, rather than leave it to the SIGKILL dropping the runtime would give it.
    ctv_agent::stop_processes().await;
    code
}

/// The next signal to stop on: its name.
async fn shutdown_signal() -> &'static str {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate()).expect("SIGTERM can be listened for");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => "SIGINT",
            _ = terminate.recv() => "SIGTERM",
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        "SIGINT"
    }
}
