//! The gateway: a MediaMTX of the agent's own serving the organisation's cameras on its network, and publishing their
//! exposures to MoQ relays (the TypeScript agent's `gateway/`). Its keys, from the configuration's `gateway` section,
//! and `relays` for the last:
//!
//! ```text
//!   streams       MediaMTX itself, who it admits, what it publishes, and where readers reach it ([`StreamsRuntime`]);
//!   metrics       what its metrics page says of each path (the telemetry agent's runtime; only its spec is made here);
//!   relayTraffic  what the relays carry of the exposures it covers ([`RelayTrafficSpec`]; the telemetry agent's
//!                 runtime, which takes the full spec, tokens and all);
//!   probes        the cameras to probe (the telemetry agent's runtime; only its spec is made here).
//! ```
//!
//! What the host calls:
//!
//! - [`GatewaySetup::new`], once at start: the ports pinned for MediaMTX (`AGENT_MEDIAMTX_PORTS`), where it listens
//!   ([`GatewayListening`], which the metrics runtime reads the metrics page's URL from: `listening.reach().metrics`),
//!   the registration of its endpoints with the studio API ([`EndpointRegistration`], closed on stopping) and the
//!   encoder probe (`EncoderProbe`, for the agent's status);
//! - [`StreamsRuntime::new`], the `streams` key's runtime, given the setup, and optionally the cameras whose clocks are
//!   trusted ([`runtime::TrustedClocks`]);
//! - [`specs`] on every configuration poll, with [`GatewayLeases`] kept between polls (made by
//!   [`GatewaySetup::leases`], so a failing push can be told);
//! - `ctv_mediamtx::hold::run_launcher` when the agent's executable is started as `<agent> mediamtx-hold ...`: the
//!   pushed paths' hook runs it.
//!
//! The modules, as the TypeScript's: [`duties`] turns the duties into paths and publishers, [`configuration`] those into
//! specs; [`spec`] is the specs; [`ports`] where MediaMTX listens, chosen before each start ([`chosen`]) and read by
//! everything that reaches it ([`listening`]); [`builders`] the config it serves; [`auth`] who it admits; [`tls`] the
//! certificate it serves with; [`endpoints`] where readers reach it; [`sockets`] the sockets its moq CLIs hold their
//! relays on; [`pushed`] the publishers of pushed paths; [`transcode`] the made sizes; [`relay_check`] whether the
//! relay has what it publishes, and [`uplink`] how its publisher's uplink is doing, read back over MoQ (ctv-agent-moq);
//! [`runtime`] puts them together.

pub mod auth;
pub mod builders;
pub mod chosen;
pub mod configuration;
pub mod duties;
pub mod endpoints;
pub mod listening;
pub mod origins;
pub mod peers;
pub mod ports;
pub mod pushed;
pub mod redact;
pub mod relay_check;
pub mod runtime;
pub mod sizes;
pub mod sockets;
pub mod spec;
pub mod tls;
pub mod transcode;
pub mod uplink;

use std::sync::Arc;

use ctv_agent_core::Ctx;
use ctv_agent_core::binaries::manifests::EncoderProbe;

pub use configuration::{GatewayLeases, GatewaySpecs, specs};
pub use endpoints::EndpointRegistration;
pub use listening::GatewayListening;
pub use ports::{DEFAULT_MEDIAMTX_PORTS, MediamtxPortPins, MediamtxPorts};
pub use runtime::StreamsRuntime;
pub use spec::{RelayTrafficSpec, StreamsSpec, spoken_relay_traffic, spoken_streams};

/// What the gateway is decided on once, when the agent starts: the ports pinned for MediaMTX, where it listens (chosen
/// before each start of it), and the registration of its endpoints with the studio API, which the agent closes on
/// stopping.
#[derive(Clone)]
pub struct GatewaySetup {
    pub pins: MediamtxPortPins,
    pub listening: GatewayListening,
    pub registration: EndpointRegistration,
    /// Which encoder the publishers make sizes with, as the agent's status says.
    pub encoder: Arc<EncoderProbe>,
}

impl GatewaySetup {
    /// MediaMTX as the agent's own child, on the ports pinned (the config's `mediamtx_ports`) and others it chooses,
    /// reached on loopback. Fails if the pins are unfit.
    pub fn new(ctx: &Ctx) -> anyhow::Result<Self> {
        let pins = match &ctx.config.mediamtx_ports {
            Some(value) => MediamtxPortPins::parse(value)?,
            None => MediamtxPortPins::default(),
        };
        let listening = GatewayListening::new(pins.over(DEFAULT_MEDIAMTX_PORTS));
        let registration = EndpointRegistration::new(ctx.studio.clone());
        Ok(Self {
            pins,
            listening,
            registration,
            encoder: Arc::new(EncoderProbe::new()),
        })
    }

    /// The leases [`specs`] keeps between polls, asking this gateway how its pushes are doing.
    pub fn leases(&self) -> GatewayLeases {
        GatewayLeases {
            listening: Some(self.listening.clone()),
            ..GatewayLeases::default()
        }
    }
}
