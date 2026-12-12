//! What the agent is started with: the host (the CLI, the desktop app) builds it, from the environment or a file.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// How the agent reaches the OBS it sends the programme through. The agent never installs or starts OBS: whoever runs
/// the machine does, with obs-websocket on, and the agent connects to it here (docs/rust-agent.md, Unmanaged OBS).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ObsConnection {
    /// obs-websocket's URL, such as `ws://127.0.0.1:4455`.
    pub url: String,
    /// obs-websocket's password, when it has authentication on.
    pub password: Option<String>,
}

impl Default for ObsConnection {
    fn default() -> Self {
        Self {
            url: "ws://127.0.0.1:4455".to_owned(),
            password: None,
        }
    }
}

/// One peer the agent serves, and how it may connect: through the relay without learning the agent's addresses
/// (`relayed`), or holepunching to it (`direct`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Peer {
    /// A lowercase hex Ed25519 public key.
    pub endpoint_id: String,
    pub allow: PeerAllow,
}

/// How a peer may connect.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerAllow {
    pub relayed: bool,
    pub direct: bool,
}

/// The native programme and its MediaMTX standby track must use the same video codec.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum NativeVideoCodec {
    #[default]
    H264,
    Hevc,
}

impl NativeVideoCodec {
    /// Shared by the desktop and CLI hosts. Leave encoder selection to the runtime.
    pub fn from_env() -> anyhow::Result<Self> {
        let Some(value) = std::env::var_os("AGENT_NATIVE_VIDEO_CODEC") else {
            return Ok(Self::default());
        };
        match value.to_str() {
            Some("" | "h264") => Ok(Self::H264),
            Some("hevc") => Ok(Self::Hevc),
            _ => anyhow::bail!("AGENT_NATIVE_VIDEO_CODEC must be h264 or hevc"),
        }
    }
}

/// What the agent is started with.
#[derive(Clone)]
pub struct AgentConfig {
    /// The agent's name, as it reports itself.
    pub name: String,
    /// A directory of the agent's own, where its runtimes keep what they install and run.
    pub directory: PathBuf,
    /// Binaries installed ahead of time (into an image, say), looked in before downloading one. Read-only.
    pub binary_cache: Option<PathBuf>,
    /// The agent's Ed25519 seed: its device's identity, and its iroh endpoint's.
    pub secret_key: [u8; 32],
    /// The studio API.
    pub studio_url: String,
    /// The peers the agent serves; without it, every peer may connect directly.
    pub peers: Option<Vec<Peer>>,
    /// Ports pinned for the gateway's MediaMTX, as `AGENT_MEDIAMTX_PORTS` gives them (`{"rtsp":9554,...}`).
    pub mediamtx_ports: Option<serde_json::Value>,
    /// A moq CLI to run in place of its release, for every MoQ job: a build of conservationtv/moq.
    pub moq: Option<PathBuf>,
    /// vignette's native runtime, `vignette-native` (inside its app bundle on macOS), for an output drawn by it.
    pub vignette_native: Option<PathBuf>,
    /// Only affects programmes drawn by the native renderer. OBS continues to publish H.264.
    pub native_video_codec: NativeVideoCodec,
    /// The OBS the programme goes out through, when the agent is an output's.
    pub obs: ObsConnection,
}

impl std::fmt::Debug for AgentConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentConfig")
            .field("name", &self.name)
            .field("directory", &self.directory)
            .field("studio_url", &self.studio_url)
            .finish_non_exhaustive()
    }
}
