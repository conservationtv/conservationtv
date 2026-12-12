//! The agent on iroh: its endpoint on the session's relay (endpoint.rs), kept leased (lease.rs), admitting the peers
//! the studio says it serves (admission.rs, peers.rs), serving the agent API (serve.rs), and dialling the
//! organisation's other agents (dial.rs).

pub mod admission;
pub mod dial;
pub mod endpoint;
pub mod lease;
pub mod peers;
pub mod serve;
