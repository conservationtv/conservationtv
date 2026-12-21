//! MediaMTX for the agent, whichever MediaMTX it runs (the gateway's, `ctv-agent-gateway`; the program's, the output's):
//! the TypeScript agent's `mediamtx/`.
//!
//! - [`config`]: a MediaMTX config ([`config::MediamtxConfig`]), the [`config::common`] step every one starts with, and
//!   [`config::render_yaml`], the file's text;
//! - [`config_file`]: the file, written so a running MediaMTX serves every write ([`config_file::ConfigFile`]);
//! - [`command`]: a command for MediaMTX to run (`runOnInit` and the like), quoted as it splits them;
//! - [`push`]: where a path's `forward` pushes to, from a connection by URL ([`push::push_destination`]);
//! - [`hold`]: the hold server ([`hold::PathHolds`]), which a hook tells that a path is held, for as long as it is; the
//!   host must run [`hold::run_launcher`] when started as `<agent> mediamtx-hold ...` ([`hold::LAUNCHER_COMMAND`]);
//! - [`metrics_page`]: reading a metrics page ([`metrics_page::read_metrics_page`]), and the rates between two reads;
//! - [`control`]: its control API, as far as the agent uses it ([`control::MediamtxApi`]);
//! - [`ports`]: choosing the ports a MediaMTX listens on before it starts ([`ports::choose_ports`]).
//!
//! The release it runs is `ctv_agent_core::binaries::manifests`' MediaMTX manifest, installed with the binary store,
//! checked by [`VERSION_ARGS`].

pub mod command;
pub mod config;
pub mod config_file;
pub mod control;
pub mod hold;
pub mod metrics_page;
pub mod ports;
pub mod push;

/// What MediaMTX's executable is asked to say its version with: it reports the release's tag.
pub const VERSION_ARGS: &[&str] = &["--version"];

pub use command::mediamtx_command;
pub use config::{MediamtxConfig, PathConf, render_yaml};
pub use config_file::ConfigFile;
pub use control::MediamtxApi;
pub use hold::PathHolds;
pub use push::push_destination;
