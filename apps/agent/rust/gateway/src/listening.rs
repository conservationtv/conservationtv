//! Where the gateway MediaMTX listens now, and how it and the agent reach each other: set before each start of it
//! (chosen.rs), and the same for as long as it runs. Whatever reaches it reads this as it does rather than keeping an
//! address: the `streams` runtime, and the telemetry crate's `metrics` key, which reads its metrics page
//! ([`GatewayListening::reach`]`.metrics`).
//!
//! Today MediaMTX is the agent's own child on the same machine, so every address is on loopback ([`local_reach`]).

use std::sync::Arc;
use std::time::Duration;

use ctv_mediamtx::MediamtxApi;
use ctv_mediamtx::config::loopback;
use parking_lot::RwLock;

use crate::auth::MEDIAMTX_AUTH_PATH;
use crate::ports::MediamtxPorts;

/// How long an unused connection to MediaMTX's control API is kept. MediaMTX closes one after 30 seconds, which no
/// setting changes, and the endpoint check asks every 30 (`endpoints::CHECK_EVERY`): a connection kept that long can be
/// closing as the check goes out on it, which reads as MediaMTX not answering. 10 seconds is well short of that, and
/// still long enough for the probes of a start, every 100 ms, to share one.
const IDLE_CONNECTION: Duration = Duration::from_secs(10);

/// Where the agent and MediaMTX reach each other, and where MediaMTX reaches its own servers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediamtxReach {
    /// MediaMTX's control API, as the agent calls it, such as `http://127.0.0.1:9997`.
    pub api: String,
    /// MediaMTX's metrics page, as the agent reads it, such as `http://127.0.0.1:9998/metrics`.
    pub metrics: String,
    /// Where the agent's server answering MediaMTX's authentication requests listens, such as `127.0.0.1:9996`.
    pub auth_listen: String,
    /// Where MediaMTX asks the agent about authentication, such as `http://127.0.0.1:9996/mediamtx/auth`.
    pub auth_callback: String,
    /// MediaMTX's RTSP server, as its own paths read one another and the publishers it runs read theirs, such as
    /// `rtsp://127.0.0.1:8554`.
    pub rtsp: String,
}

/// How the agent and a MediaMTX on the same machine, listening on `ports`, reach each other: all on loopback.
pub fn local_reach(ports: &MediamtxPorts) -> MediamtxReach {
    MediamtxReach {
        api: format!("http://{}", loopback(ports.api)),
        metrics: format!("http://{}/metrics", loopback(ports.metrics)),
        auth_listen: loopback(ports.auth),
        auth_callback: format!("http://{}{MEDIAMTX_AUTH_PATH}", loopback(ports.auth)),
        rtsp: format!("rtsp://{}", loopback(ports.rtsp)),
    }
}

struct Current {
    ports: MediamtxPorts,
    reach: MediamtxReach,
}

/// Where the gateway MediaMTX listens now. Clones share it: made once by the host, given to the `streams` runtime and
/// to whatever else reaches MediaMTX.
#[derive(Clone)]
pub struct GatewayListening {
    current: Arc<RwLock<Current>>,
    http: reqwest::Client,
}

impl GatewayListening {
    /// Listening on `ports` until told otherwise: MediaMTX's own, with the operator's pins over them, to start with.
    pub fn new(ports: MediamtxPorts) -> Self {
        let reach = local_reach(&ports);
        let http = reqwest::Client::builder()
            .pool_idle_timeout(IDLE_CONNECTION)
            .build()
            .unwrap_or_default();
        Self {
            current: Arc::new(RwLock::new(Current { ports, reach })),
            http,
        }
    }

    pub fn ports(&self) -> MediamtxPorts {
        self.current.read().ports
    }

    pub fn reach(&self) -> MediamtxReach {
        self.current.read().reach.clone()
    }

    /// Its control API, where it listens now.
    pub fn api(&self) -> MediamtxApi {
        MediamtxApi::with_client(self.current.read().reach.api.clone(), self.http.clone())
    }

    /// Where MediaMTX listens from its next start on.
    pub fn set(&self, ports: MediamtxPorts) {
        let reach = local_reach(&ports);
        *self.current.write() = Current { ports, reach };
    }
}
