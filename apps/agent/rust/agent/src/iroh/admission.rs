//! Which peers the agent serves, and whether each may learn its IP addresses. A peer allowed `direct` holepunches to
//! the agent; one allowed only `relayed` is served through the relay, its connection accepted without NAT traversal so
//! the agent never advertises its addresses to it; anyone else is refused before the handshake.
//!
//! The decision is made on the endpoint ID the relay authenticated, before the handshake, which then proves the same ID.

use ctv_agent_core::config::Peer;
use iroh::endpoint::IncomingAddr;

/// How an incoming connection is let in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    /// Accepted, holepunching as it likes.
    Direct,
    /// Accepted through the relay alone, without NAT traversal.
    Relayed,
    /// Refused before the handshake.
    Refuse,
}

impl Admission {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Relayed => "relayed",
            Self::Refuse => "refuse",
        }
    }
}

/// How `remote` is let in, given the peers the agent serves (`None`: anyone, directly).
pub fn decide(peers: Option<&[Peer]>, remote: &IncomingAddr) -> Admission {
    let Some(peers) = peers else {
        return Admission::Direct;
    };
    match remote {
        // Over IP the peer is unknown until the handshake, but it already has one of the agent's addresses: nothing
        // is left to hide.
        IncomingAddr::Ip(_) => Admission::Direct,
        IncomingAddr::Relay { endpoint_id, .. } => {
            let id = endpoint_id.to_string();
            match peers.iter().find(|peer| peer.endpoint_id == id) {
                Some(peer) if peer.allow.direct => Admission::Direct,
                Some(peer) if peer.allow.relayed => Admission::Relayed,
                _ => Admission::Refuse,
            }
        }
        _ => Admission::Refuse,
    }
}
