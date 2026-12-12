//! Where the agent can be reached on its own network, found on its interfaces and reported to the studio API
//! (`deviceAddresses.replace`), which keeps the latest report against the agent's device. That is what lets anything
//! else, a DNS record for the gateway say, point readers on the network at the agent.
//!
//! Every address an interface carries is reported except those useless off this machine: loopback, and link-local.
//! The one the default route leaves by is `preferred`: the kernel says which when a UDP socket is connected to an
//! address on the internet, which sends nothing. On a machine with several networks, cameras on one and the internet
//! on another, that may not be the interface readers use, which is why the rest are reported too.

use std::net::{IpAddr, SocketAddr, UdpSocket};

use conservationtv_studio_sdk::Client;
use conservationtv_studio_sdk::versions::device_addresses_replace_v1::{
    DeviceAddressReplaceV1AddressesItem, DeviceAddressReplaceV1Params,
};
use parking_lot::Mutex;
use serde::Serialize;
use sysinfo::Networks;

/// An address the agent found on one of its interfaces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LanAddress {
    pub address: String,
    /// The interface, as the machine names it: `eth0`, `en0`, `Ethernet`.
    pub interface: String,
    /// Whether the default route leaves by it.
    pub preferred: bool,
}

/// An address on the internet, for the kernel to route to. Nothing is sent to it.
const ROUTE_PROBE: &str = "1.1.1.1:53";

/// Whether an address of one of this machine's interfaces could reach it from another machine on the same network.
fn reachable(address: &IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_link_local(),
        // IPv6 link-local is `fe80::/10`.
        IpAddr::V6(v6) => !v6.is_loopback() && (v6.segments()[0] & 0xffc0) != 0xfe80,
    }
}

/// The address the default route leaves by, or none on a machine with no route to the internet.
pub fn default_route_address() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket
        .connect(ROUTE_PROBE.parse::<SocketAddr>().ok()?)
        .ok()?;
    Some(socket.local_addr().ok()?.ip())
}

/// Every address this machine can be reached at from its network, the default route's first.
pub fn lan_addresses() -> Vec<LanAddress> {
    let preferred = default_route_address();
    let networks = Networks::new_with_refreshed_list();
    let mut found = Vec::new();
    for (name, data) in networks.list() {
        for network in data.ip_networks() {
            if !reachable(&network.addr) {
                continue;
            }
            found.push(LanAddress {
                address: network.addr.to_string(),
                interface: name.clone(),
                preferred: Some(network.addr) == preferred,
            });
        }
    }
    found.sort_by(|a, b| {
        b.preferred
            .cmp(&a.preferred)
            .then_with(|| a.address.cmp(&b.address))
    });
    found.dedup();
    found
}

/// Reports the agent's addresses to the studio API, each time they differ from what it last accepted.
#[derive(Default)]
pub struct AddressReporter {
    /// The addresses last accepted, as JSON, so an unchanged set is not reported again.
    accepted: Mutex<Option<String>>,
}

impl AddressReporter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Report `addresses` unless they are what was last accepted. Fails if that fails, to be tried again next time.
    pub async fn submit(&self, studio: &Client, addresses: &[LanAddress]) -> anyhow::Result<()> {
        let serialised = serde_json::to_string(addresses)?;
        if self.accepted.lock().as_deref() == Some(serialised.as_str()) {
            return Ok(());
        }
        // An address or interface the contract would refuse (an interface's name over 120 characters, say) is left
        // out rather than failing the rest.
        let items = addresses
            .iter()
            .filter_map(|each| {
                Some(DeviceAddressReplaceV1AddressesItem {
                    address: each.address.parse().ok()?,
                    interface: each.interface.as_str().try_into().ok()?,
                    preferred: each.preferred,
                })
            })
            .collect();
        studio.handshake().await?;
        studio
            .device_addresses()
            .replace()
            .v1(DeviceAddressReplaceV1Params::new(items))
            .await?;
        *self.accepted.lock() = Some(serialised);
        Ok(())
    }

    /// Forget what was accepted, so the next submission reports whatever it finds.
    pub fn clear(&self) {
        *self.accepted.lock() = None;
    }
}
