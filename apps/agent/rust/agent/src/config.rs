//! What the agent is started with, from the environment: the same variables as the TypeScript runner
//! (apps/agent/runner/src/env/config.ts), plus `AGENT_OBS_URL` and `AGENT_OBS_PASSWORD` for the OBS the agent connects
//! to rather than runs (docs/rust-agent.md). An invalid environment fails at startup rather than serving.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context as _, bail};
use ctv_agent_core::config::{AgentConfig, NativeVideoCodec, ObsConnection, Peer};

/// The agent's configuration, and how the process around it behaves.
pub struct Environment {
    pub agent: AgentConfig,
    /// How long in-flight requests get to finish after a shutdown signal before the process exits anyway.
    pub shutdown_delay: Duration,
}

/// One variable, when it is set and not empty.
fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

/// Reads the environment.
pub fn from_env() -> anyhow::Result<Environment> {
    let name = var("AGENT_NAME").unwrap_or_else(|| "agent".to_owned());

    // `conservationtv`: an agent of an organisation, whose sessions come from the studio API. `direct` (on its own, on
    // n0's relays) is refused here as the TypeScript agent refuses it when it starts.
    match var("AGENT_MODE").as_deref() {
        None | Some("conservationtv") => {}
        Some("direct") => bail!("Agents cannot currently be started in direct mode."),
        Some(other) => bail!("AGENT_MODE must be conservationtv or direct, not {other}"),
    }
    let studio_url = var("STUDIO_API_URL")
        .or_else(|| var("AGENT_STUDIO_URL"))
        .context("AGENT_MODE=conservationtv needs STUDIO_API_URL")?;
    url::Url::parse(&studio_url)
        .with_context(|| format!("STUDIO_API_URL is not a URL: {studio_url}"))?;

    let secret_key = secret_key(&var("AGENT_SECRET_KEY").context("AGENT_SECRET_KEY is required")?)?;
    let directory = absolute(Path::new(
        &var("AGENT_DATA_DIR").unwrap_or_else(|| "data".to_owned()),
    ))?;
    let binary_cache = var("AGENT_BINARY_CACHE").map(PathBuf::from);
    let peers = var("AGENT_PEERS_FILE")
        .map(|file| peers_file(Path::new(&file)))
        .transpose()?;
    let mediamtx_ports = var("AGENT_MEDIAMTX_PORTS")
        .map(|text| {
            let ports: serde_json::Value =
                serde_json::from_str(&text).context("AGENT_MEDIAMTX_PORTS is not JSON")?;
            if !ports.is_object() {
                bail!("AGENT_MEDIAMTX_PORTS must be a JSON object, such as {{\"rtsp\":9554}}");
            }
            Ok(ports)
        })
        .transpose()?;
    // The moq CLI build the agent runs, given one, by its absolute path.
    let moq = var("AGENT_MOQ")
        .map(|path| absolute(Path::new(&path)))
        .transpose()?;
    // vignette's native runtime, for an output it draws: its executable, by its absolute path.
    let vignette_native = var("AGENT_VIGNETTE_NATIVE")
        .map(|path| absolute(Path::new(&path)))
        .transpose()?;

    // The OBS the programme goes out through: `AGENT_OBS_URL`, or the TypeScript runner's port on this machine.
    let mut obs = ObsConnection::default();
    if let Some(url) = var("AGENT_OBS_URL") {
        obs.url = url;
    } else if let Some(port) = var("AGENT_OBS_WEBSOCKET_PORT") {
        let port: u16 = port
            .parse()
            .ok()
            .filter(|port| *port > 0)
            .context("AGENT_OBS_WEBSOCKET_PORT must be a port")?;
        obs.url = format!("ws://127.0.0.1:{port}");
    }
    obs.password = var("AGENT_OBS_PASSWORD");
    // The OBS must run on this machine: it streams to the program MediaMTX on loopback and records into the agent's
    // directories, neither of which another machine's OBS could reach.
    let host = url::Url::parse(&obs.url)
        .with_context(|| format!("AGENT_OBS_URL is not a URL: {}", obs.url))?
        .host_str()
        .map(|host| host.trim_matches(['[', ']']).to_owned());
    let loopback = host.as_deref().is_some_and(|host| {
        host == "localhost"
            || host
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    });
    if !loopback {
        bail!(
            "AGENT_OBS_URL must be an OBS on this machine (localhost or 127.0.0.1), not {}",
            obs.url
        );
    }

    let shutdown_delay = match var("SHUTDOWN_DELAY_MS") {
        None => Duration::from_secs(10),
        Some(text) => {
            let ms: u64 = text
                .parse()
                .ok()
                .filter(|ms| *ms > 0)
                .context("SHUTDOWN_DELAY_MS must be a positive integer")?;
            Duration::from_millis(ms)
        }
    };

    let agent = AgentConfig {
        name,
        directory,
        binary_cache,
        secret_key,
        studio_url,
        peers,
        mediamtx_ports,
        moq,
        vignette_native,
        native_video_codec: NativeVideoCodec::from_env()?,
        obs,
    };
    Ok(Environment {
        agent,
        shutdown_delay,
    })
}

/// The 32-byte Ed25519 seed, from 64 hex digits.
fn secret_key(text: &str) -> anyhow::Result<[u8; 32]> {
    let bytes = hex::decode(text).ok().filter(|bytes| bytes.len() == 32);
    let bytes = bytes.context("AGENT_SECRET_KEY must be 32 bytes of hex")?;
    let mut key = [0u8; 32];
    key.copy_from_slice(&bytes);
    Ok(key)
}

/// `path`, resolved against the working directory.
fn absolute(path: &Path) -> anyhow::Result<PathBuf> {
    if path.is_absolute() {
        return Ok(path.to_owned());
    }
    Ok(std::env::current_dir()
        .context("The working directory can't be read")?
        .join(path))
}

/// The peers file: `[{ endpointId, allow: { relayed, direct } }]`.
fn peers_file(path: &Path) -> anyhow::Result<Vec<Peer>> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("AGENT_PEERS_FILE {} can't be read", path.display()))?;
    let peers: Vec<Peer> = serde_json::from_str(&text)
        .with_context(|| format!("AGENT_PEERS_FILE {} is not a list of peers", path.display()))?;
    for peer in &peers {
        let valid = peer.endpoint_id.len() == 64
            && peer
                .endpoint_id
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if !valid {
            bail!(
                "AGENT_PEERS_FILE: {} is not a lowercase hex Ed25519 public key",
                peer.endpoint_id
            );
        }
    }
    Ok(peers)
}
