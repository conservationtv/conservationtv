//! What every runtime of the conservation.tv agent shares (docs/rust-agent.md):
//!
//! - [`config`]: what the agent is started with;
//! - [`services`]: the services every runtime is given, in place of the TypeScript agent's `use*()` stores;
//! - [`converge`]: keys, each converged by a [`converge::Runtime`] to the spec the studio configuration gives it;
//! - [`process`]: child processes the agent supervises (MediaMTX, moq);
//! - [`redact`]: keeping what admits a URL out of those processes' logs;
//! - [`moq_cli`]: what the moq CLIs the agent runs hold their relays by: the sockets it hosts for them and the relays
//!   on each;
//! - [`binaries`]: the store the agent installs the binaries it runs into;
//! - [`reporting`]: metrics, events and logs to the studio API, and the log tail the agent API serves;
//! - [`relays`]: which MoQ relays answer;
//! - [`studio`]: leases on what the studio API hands out, and dialling a relay.

pub mod binaries;
pub mod cadence;
pub mod config;
pub mod converge;
pub mod files;
pub mod json;
pub mod moq_cli;
pub mod process;
pub mod redact;
pub mod relays;
pub mod reporting;
pub mod services;
pub mod studio;

pub use converge::{Cancel, Runtime};
pub use services::{Ctx, Services};
