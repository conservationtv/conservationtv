//! The ports the gateway MediaMTX listens on, chosen before each start of it (chosen.rs) and never while it runs:
//!
//! - one the operator pins (the runner's `AGENT_MEDIAMTX_PORTS`, for a firewalled site or a Docker port mapping) is
//!   used as given and never moved: if another program has it, that start fails, saying which, and is tried again;
//! - any other is the one used last time, remembered in the gateway's directory, else MediaMTX's own below; if that
//!   is taken, or MediaMTX could not bind it the last time it started, another free one is chosen, remembered, and
//!   said with a warning and a `mediamtx.port.moved` event. RTP and RTCP (and SRTP and SRTCP) are an even port and the
//!   next. The three on loopback (the control API, the metrics page, and the agent's answers to MediaMTX's
//!   authentication requests) are chosen the same way, but only the agent reaches them, so a move is only logged.
//!
//! The studio API is never told what they are by configuration: the agent registers where its servers actually listen
//! (endpoints.rs), and `connect` hands out those. Everything on this machine that reaches MediaMTX reads where it
//! listens now (listening.rs).

use std::collections::BTreeSet;

use ctv_mediamtx::ports::{PortUse, Scope, Transport};
use serde::{Deserialize, Serialize};

/// Every port MediaMTX listens on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediamtxPorts {
    /// RTSP, and its RTP and RTCP over UDP: RTP's even, RTCP's the next.
    pub rtsp: u16,
    pub rtp: u16,
    pub rtcp: u16,
    /// RTSPS, and its SRTP and SRTCP over UDP, served beside RTSP once the gateway has a certificate.
    pub rtsps: u16,
    pub srtp: u16,
    pub srtcp: u16,
    pub rtmp: u16,
    /// RTMPS, served beside RTMP once the gateway has a certificate.
    pub rtmps: u16,
    /// HLS, over HTTP, or HTTPS once the gateway has a certificate.
    pub hls: u16,
    /// WebRTC's HTTP server, for WHIP and WHEP, HTTPS once the gateway has a certificate, and its ICE over UDP.
    pub webrtc: u16,
    pub webrtc_udp: u16,
    pub srt: u16,
    /// The control API, on loopback.
    pub api: u16,
    /// The metrics page, on loopback.
    pub metrics: u16,
    /// Where the agent answers MediaMTX's authentication requests, on loopback.
    pub auth: u16,
}

/// The ports an operator pins, each used as given and never moved; a pair's two are given together.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediamtxPortPins {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtp: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtcp: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsps: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub srtp: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub srtcp: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtmp: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtmps: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hls: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webrtc: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webrtc_udp: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub srt: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<u16>,
}

/// Whether a pair's ports, if either is given, are an even port and the next.
fn paired(first: Option<u16>, second: Option<u16>) -> bool {
    match (first, second) {
        (None, None) => true,
        (Some(first), Some(second)) => first % 2 == 0 && u32::from(second) == u32::from(first) + 1,
        _ => false,
    }
}

impl MediamtxPortPins {
    /// The pins as `AGENT_MEDIAMTX_PORTS` gives them (`{"rtsp":9554,...}`), checked: each port used once, and a
    /// pair's an even port and the next.
    pub fn parse(value: &serde_json::Value) -> anyhow::Result<Self> {
        let pins: Self = serde_json::from_value(value.clone())?;
        pins.check()?;
        Ok(pins)
    }

    /// Fails unless each port is used once, and each pair's is an even port and the next.
    pub fn check(&self) -> anyhow::Result<()> {
        let given: Vec<u16> = ROLES_WITH_PAIRS
            .iter()
            .filter_map(|role| self.get(role))
            .collect();
        let distinct: BTreeSet<u16> = given.iter().copied().collect();
        anyhow::ensure!(distinct.len() == given.len(), "Each port may be used once");
        anyhow::ensure!(
            paired(self.rtp, self.rtcp),
            "RTP needs an even port, and RTCP the next"
        );
        anyhow::ensure!(
            paired(self.srtp, self.srtcp),
            "SRTP needs an even port, and SRTCP the next"
        );
        Ok(())
    }

    /// The pin for `role`, by its name in the pins (`webrtcUdp`, say).
    pub fn get(&self, role: &str) -> Option<u16> {
        match role {
            "rtsp" => self.rtsp,
            "rtp" => self.rtp,
            "rtcp" => self.rtcp,
            "rtsps" => self.rtsps,
            "srtp" => self.srtp,
            "srtcp" => self.srtcp,
            "rtmp" => self.rtmp,
            "rtmps" => self.rtmps,
            "hls" => self.hls,
            "webrtc" => self.webrtc,
            "webrtcUdp" => self.webrtc_udp,
            "srt" => self.srt,
            "api" => self.api,
            "metrics" => self.metrics,
            "auth" => self.auth,
            _ => None,
        }
    }

    /// These pins, over `ports`.
    pub fn over(&self, ports: MediamtxPorts) -> MediamtxPorts {
        MediamtxPorts {
            rtsp: self.rtsp.unwrap_or(ports.rtsp),
            rtp: self.rtp.unwrap_or(ports.rtp),
            rtcp: self.rtcp.unwrap_or(ports.rtcp),
            rtsps: self.rtsps.unwrap_or(ports.rtsps),
            srtp: self.srtp.unwrap_or(ports.srtp),
            srtcp: self.srtcp.unwrap_or(ports.srtcp),
            rtmp: self.rtmp.unwrap_or(ports.rtmp),
            rtmps: self.rtmps.unwrap_or(ports.rtmps),
            hls: self.hls.unwrap_or(ports.hls),
            webrtc: self.webrtc.unwrap_or(ports.webrtc),
            webrtc_udp: self.webrtc_udp.unwrap_or(ports.webrtc_udp),
            srt: self.srt.unwrap_or(ports.srt),
            api: self.api.unwrap_or(ports.api),
            metrics: self.metrics.unwrap_or(ports.metrics),
            auth: self.auth.unwrap_or(ports.auth),
        }
    }
}

const ROLES_WITH_PAIRS: [&str; 15] = [
    "rtsp",
    "rtp",
    "rtcp",
    "rtsps",
    "srtp",
    "srtcp",
    "rtmp",
    "rtmps",
    "hls",
    "webrtc",
    "webrtcUdp",
    "srt",
    "api",
    "metrics",
    "auth",
];

/// MediaMTX's own ports.
pub const DEFAULT_MEDIAMTX_PORTS: MediamtxPorts = MediamtxPorts {
    rtsp: 8554,
    rtp: 8000,
    rtcp: 8001,
    rtsps: 8322,
    srtp: 8004,
    srtcp: 8005,
    rtmp: 1935,
    rtmps: 1936,
    hls: 8888,
    webrtc: 8889,
    webrtc_udp: 8189,
    srt: 8890,
    api: 9997,
    metrics: 9998,
    auth: 9996,
};

impl MediamtxPorts {
    /// The port of `role`, by its name in the pins.
    pub fn get(&self, role: &str) -> Option<u16> {
        self.as_pins().get(role)
    }

    /// Every port, as pins.
    pub fn as_pins(&self) -> MediamtxPortPins {
        MediamtxPortPins {
            rtsp: Some(self.rtsp),
            rtp: Some(self.rtp),
            rtcp: Some(self.rtcp),
            rtsps: Some(self.rtsps),
            srtp: Some(self.srtp),
            srtcp: Some(self.srtcp),
            rtmp: Some(self.rtmp),
            rtmps: Some(self.rtmps),
            hls: Some(self.hls),
            webrtc: Some(self.webrtc),
            webrtc_udp: Some(self.webrtc_udp),
            srt: Some(self.srt),
            api: Some(self.api),
            metrics: Some(self.metrics),
            auth: Some(self.auth),
        }
    }
}

/// Whether a port is reached by readers on the network or only by the agent, on loopback.
pub fn scope_of(role: &str) -> Scope {
    PORT_ROLES
        .iter()
        .find(|(name, _)| *name == role)
        .map_or(Scope::Any, |(_, port_use)| port_use.scope)
}

const fn any(transport: Transport, pair: bool) -> PortUse {
    PortUse {
        transport,
        scope: Scope::Any,
        pair,
    }
}

const fn local() -> PortUse {
    PortUse {
        transport: Transport::Tcp,
        scope: Scope::Loopback,
        pair: false,
    }
}

/// Every port chosen on its own (all but RTCP and SRTCP, the port after RTP's and SRTP's), in the order they are
/// chosen, and how its server listens on it (MediaMTX's `:<port>` is every interface).
pub const PORT_ROLES: [(&str, PortUse); 13] = [
    ("rtsp", any(Transport::Tcp, false)),
    ("rtp", any(Transport::Udp, true)),
    ("rtsps", any(Transport::Tcp, false)),
    ("srtp", any(Transport::Udp, true)),
    ("rtmp", any(Transport::Tcp, false)),
    ("rtmps", any(Transport::Tcp, false)),
    ("hls", any(Transport::Tcp, false)),
    ("webrtc", any(Transport::Tcp, false)),
    ("webrtcUdp", any(Transport::Udp, false)),
    ("srt", any(Transport::Udp, false)),
    ("api", local()),
    ("metrics", local()),
    ("auth", local()),
];
