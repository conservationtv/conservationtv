//! What the moq CLIs the agent runs (the gateway's publishers and transcoders, the output's inputs and previews) hold
//! their relays by: the sockets the agent hosts for them ([`sockets`]) and the relays each holds at once ([`peers`]).

pub mod peers;
pub mod sockets;

pub use peers::{PeerDialing, RelayEntry, peer_dialing, peer_entries, reader_peers, relay_at};
pub use sockets::{
    MoqSockets, MoqStatus, OnStatus, PushSocket, RefusalKind, RenditionSize, SocketUse,
    status_relay,
};
