//! What the agent measures (the TypeScript agent's `machine/`, `gateway/metrics/` and `gateway/relay-traffic/`): three
//! keys, each a [`ctv_agent_core::Runtime`] whose status serialises as the agent contract's `system.get` (v3) says.
//!
//! ```text
//!   machine       the machine the agent runs on, sampled and reported, and where it can be reached ([`MachineRuntime`]);
//!   metrics       what the gateway MediaMTX's metrics page says of each path ([`MetricsRuntime`]);
//!   relayTraffic  what the MoQ relays carry of the exposures the agent covers ([`RelayTrafficRuntime`]).
//! ```
//!
//! What the host calls:
//!
//! - [`MachineRuntime::new`]`(&ctx)`: spec `system_spec_v3::SystemMachine`, status `system_get_v3::SystemMachineRuntime`.
//!   Every agent runs it; its spec is the agent's own (`intervalMs`), not the configuration's.
//! - [`MetricsRuntime::new`]`(&ctx, &gateway_setup)`: spec `system_spec_v3::SystemMetrics` (made by
//!   `ctv_agent_gateway::specs`), status `system_get_v3::SystemMetricsRuntime`. It reads the metrics page where the
//!   gateway MediaMTX listens at each read (`GatewaySetup.listening.reach().metrics`); [`MetricsRuntime::with_url`]
//!   takes any other source of that URL.
//! - [`RelayTrafficRuntime::new`]`(&ctx)`: spec `ctv_agent_gateway::RelayTrafficSpec` (tokens and all, made by
//!   `ctv_agent_gateway::specs`), status `current::SystemRelayTrafficRuntime`.
//!
//! None of them has a configuration mapping of its own: the gateway crate's `specs` makes `metrics` and `relayTraffic`.
//!
//! The relays' traffic stats are followed over MoQ ([`relay_traffic::follow`]) and watched broadcasts read back through
//! the relay (`ctv_agent_gateway::relay_check`), both on `ctv-agent-moq`; the relays' stats pages (IRLrelays) are
//! polled as the TypeScript does.

pub mod machine;
pub mod metrics;
pub mod relay_traffic;

pub use machine::MachineRuntime;
pub use metrics::MetricsRuntime;
pub use relay_traffic::RelayTrafficRuntime;

use tokio::sync::watch;
use tokio::task::JoinHandle;

/// A status kept by one watch, given as another type: each change of `source` mapped by `map`, for as long as the
/// returned task runs.
pub(crate) fn mapped<A, B>(
    mut source: watch::Receiver<A>,
    map: impl Fn(&A) -> B + Send + Sync + 'static,
) -> (watch::Receiver<B>, JoinHandle<()>)
where
    A: Send + Sync + 'static,
    B: Send + Sync + 'static,
{
    let first = map(&source.borrow_and_update());
    let (sender, receiver) = watch::channel(first);
    let task = tokio::spawn(async move {
        while source.changed().await.is_ok() {
            let next = map(&source.borrow_and_update());
            sender.send_replace(next);
        }
    });
    (receiver, task)
}

/// Now, as ISO 8601 with milliseconds, as JavaScript's `toISOString` writes it.
pub(crate) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
