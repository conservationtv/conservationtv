//! What every MediaMTX the agent runs is configured with, whichever it is: the gateway's (`ctv-agent-gateway`) and the
//! program MediaMTX's (the output's). Each assembles its config in steps over one [`MediamtxConfig`], [`common`]
//! first. The per-stream pull has a config of its own that listens on nothing.
//!
//! Every listener MediaMTX opens is either off or on a port the agent chose, in each config: a server left to
//! MediaMTX's defaults binds a port nobody checked, and a taken one stops MediaMTX starting at all. As of v1.21.2 its
//! defaults listen on: the control API (:9997), metrics (:9998), pprof (:9999), playback (:9996), RTSP (:8554, RTSPS
//! :8322), RTP/RTCP (:8000/:8001) and SRTP/SRTCP (:8004/:8005) over UDP, RTSP multicast (8002/8003, SRTP's 8006/8007),
//! RTMP (:1935, RTMPS :1936), HLS (:8888), WebRTC (:8889, ICE over UDP :8189, over TCP off), SRT (:8890, UDP) and MoQ
//! (:8892 over TCP and UDP, QUIC :8893, with a key it writes to its working directory). pprof, playback and MoQ are
//! off here for all of them: the agent publishes MoQ with the moq CLI, never through MediaMTX's server. When MediaMTX
//! is upgraded, read the new release's mediamtx.yml (packages/mediamtx/spec) for any listener it adds, and turn it off
//! here or give it a port.
//!
//! The config is typed for what the agent sets, with anything else kept as JSON beside it (`other`). It is written as
//! JSON, which is YAML too: MediaMTX reads its config as YAML 1.1 and turns it into JSON itself, so a JSON document is
//! read exactly, and every string stays a string (`rtspEncryption: "no"` is never taken for `false`).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Where a MediaMTX's control API and metrics page listen, on loopback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediamtxControlPorts {
    pub api: u16,
    pub metrics: u16,
}

/// How a secure listener is served beside a plain one (RTSP's and RTMP's).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Encryption {
    No,
    Optional,
    Strict,
}

/// Who MediaMTX asks whether to admit a reader or publisher.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthMethod {
    Internal,
    Http,
    Jwt,
}

/// What a reader or publisher does, as MediaMTX's auth names it, and on which path (any, without one).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthPermission {
    /// `publish`, `read`, `playback`, `api`, `metrics` or `pprof`.
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

impl AuthPermission {
    /// `action` on any path.
    pub fn any(action: &str) -> Self {
        Self {
            action: action.to_owned(),
            path: None,
        }
    }
}

/// A user MediaMTX admits itself (`authMethod: internal`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthInternalUser {
    pub user: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ips: Vec<String>,
    pub permissions: Vec<AuthPermission>,
}

/// A `forward` destination, as MediaMTX takes it: where it pushes a path, and the bearer token a WHIP endpoint is
/// presented. Never logged: it carries what admits it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardDest {
    pub dest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whip_bearer_token: Option<String>,
}

impl std::fmt::Debug for ForwardDest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ForwardDest").finish_non_exhaustive()
    }
}

/// One path's config, as the agent sets it; anything else in `other`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathConf {
    /// Where it is pulled from: a URL, or `publisher` (the default) to be pushed to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Pull the source only while someone reads the path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_on_demand: Option<bool>,
    /// How an RTSP source is read: `udp`, `multicast`, `tcp` or `automatic`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp_transport: Option<String>,
    /// Pass on the source's own capture times rather than stamping frames as they arrive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_absolute_timestamp: Option<bool>,
    /// Where the path is pushed to, as it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forward: Option<Vec<ForwardDest>>,
    /// A command run while MediaMTX runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_on_init: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_on_init_restart: Option<bool>,
    /// A command run while the path is read and has no source of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_on_demand: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_on_demand_restart: Option<bool>,
    /// A command run while the path is available (published, or pulled).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_on_available: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_on_available_restart: Option<bool>,
    /// Any other of MediaMTX's path settings, by its name.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

/// A MediaMTX config: the settings the agent sets, typed; any other in `other`; and the paths.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediamtxConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_destinations: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_queue_size: Option<u32>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pprof: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playback: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moq: Option<bool>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_method: Option<AuthMethod>,
    #[serde(
        default,
        rename = "authHTTPAddress",
        skip_serializing_if = "Option::is_none"
    )]
    pub auth_http_address: Option<String>,
    #[serde(
        default,
        rename = "authHTTPExclude",
        skip_serializing_if = "Option::is_none"
    )]
    pub auth_http_exclude: Option<Vec<AuthPermission>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_internal_users: Option<Vec<AuthInternalUser>>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp_transports: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp_encryption: Option<Encryption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsps_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtp_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtcp_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub srtp_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub srtcp_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp_server_cert: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp_server_key: Option<String>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtmp: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtmp_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtmps_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtmp_encryption: Option<Encryption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtmp_server_cert: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtmp_server_key: Option<String>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hls: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hls_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hls_encryption: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hls_server_cert: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hls_server_key: Option<String>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webrtc: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webrtc_address: Option<String>,
    #[serde(
        default,
        rename = "webrtcLocalUDPAddress",
        skip_serializing_if = "Option::is_none"
    )]
    pub webrtc_local_udp_address: Option<String>,
    #[serde(
        default,
        rename = "webrtcLocalTCPAddress",
        skip_serializing_if = "Option::is_none"
    )]
    pub webrtc_local_tcp_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webrtc_encryption: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webrtc_server_cert: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webrtc_server_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webrtc_additional_hosts: Option<Vec<String>>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub srt: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub srt_address: Option<String>,

    /// Any other of MediaMTX's global settings, by its name.
    #[serde(flatten)]
    pub other: Map<String, Value>,

    /// Each path, by its name.
    pub paths: BTreeMap<String, PathConf>,
}

/// Where a loopback-only server listens: `127.0.0.1:<port>`.
pub fn loopback(port: u16) -> String {
    format!("127.0.0.1:{port}")
}

/// The common step, first in every MediaMTX's config: logs to stdout, which each runtime sends to its log file; the
/// control API and metrics page on loopback only; no pprof, playback or MoQ server. Each reader's queue of outgoing
/// packets is 4096 rather than MediaMTX's 512.
pub fn common(config: &mut MediamtxConfig, ports: MediamtxControlPorts) {
    config.log_level = Some("info".to_owned());
    config.log_destinations = Some(vec!["stdout".to_owned()]);
    config.write_queue_size = Some(4096);
    config.api = Some(true);
    config.api_address = Some(loopback(ports.api));
    config.metrics = Some(true);
    config.metrics_address = Some(loopback(ports.metrics));
    config.pprof = Some(false);
    config.playback = Some(false);
    config.moq = Some(false);
}

/// Whether `name` is a path name MediaMTX takes: segments of letters, digits, `_`, `-`, `.` and `~`, separated by
/// `/`, or a regular expression (`~^...`), or one of its catch-alls.
fn valid_path_name(name: &str) -> bool {
    if name.starts_with('~') || name == "all" || name == "all_others" {
        return name.len() > 1;
    }
    !name.is_empty()
        && name.split('/').all(|segment| {
            !segment.is_empty()
                && segment
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '~'))
        })
}

/// Why `config` is unfit to serve, if it is: each thing wrong with it.
pub fn problems(config: &MediamtxConfig) -> Vec<String> {
    let mut problems = Vec::new();
    for (name, path) in &config.paths {
        if !valid_path_name(name) {
            problems.push(format!("paths.{name}: not a path name MediaMTX takes"));
        }
        if path.source.as_deref() == Some("") {
            problems.push(format!("paths.{name}.source: empty"));
        }
        for (index, forward) in path.forward.iter().flatten().enumerate() {
            if forward.dest.is_empty() {
                problems.push(format!("paths.{name}.forward.{index}.dest: empty"));
            }
        }
    }
    if config.auth_method == Some(AuthMethod::Http)
        && config.auth_http_address.as_deref().unwrap_or("").is_empty()
    {
        problems.push("authHTTPAddress: required with authMethod http".to_owned());
    }
    problems
}

/// The config file's text. Fails if the config is unfit to serve, naming what made it so.
pub fn render_yaml(config: &MediamtxConfig) -> anyhow::Result<String> {
    let problems = problems(config);
    if !problems.is_empty() {
        anyhow::bail!(
            "The MediaMTX config is unfit to serve: {}",
            problems.join("; ")
        );
    }
    let body = serde_json::to_string_pretty(config)?;
    Ok(format!(
        "# Written by the conservation.tv connector: JSON, which MediaMTX reads as YAML.\n{body}\n"
    ))
}
