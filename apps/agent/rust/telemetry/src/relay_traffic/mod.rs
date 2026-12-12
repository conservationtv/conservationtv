//! The `relayTraffic` key: what the MoQ relays carry of the exposures the agent covers, as the relays count it
//! ([`runtime`]), from each relay node's stats followed over MoQ ([`follow`]) and summed
//! ([`counters`]), and from the stats pages of relays that answer with one ([`pages`]).

pub mod counters;
pub mod follow;
pub mod pages;
pub mod runtime;

pub use runtime::RelayTrafficRuntime;
