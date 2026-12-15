//! The conservation.tv agent as a library: what runs every key of the system the studio configures
//! (docs/rust-agent.md), for a host to run. The `ctv-agent` binary (main.rs) is one host, configured from the
//! environment and logging JSON to the console; the desktop app (apps/agent/desktop) is another, configured by signing
//! in and logging to a file.
//!
//! A host:
//!
//! 1. calls [`prelude`] first thing in `main`, since its own executable is what the agent runs as its subcommands;
//! 2. makes a [`Host`], and installs the tracing layer it comes with beside its own;
//! 3. starts a [`RunningAgent`] from an [`AgentConfig`](ctv_agent_core::config::AgentConfig), reads its status and the
//!    log tail while it runs, and stops it, then [`stop_processes`] for whatever it didn't get to stop.

mod agent;
mod api;
pub mod config;
mod events;
mod host;
mod iroh;
mod seed;
mod system;

pub use ctv_agent_output::spec::Renderer;
pub use host::{
    DEFAULT_LOG_FILTER, Host, KeyApply, RunningAgent, key_applies, prelude, stop_processes,
};
