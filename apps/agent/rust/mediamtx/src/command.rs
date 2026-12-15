//! A command for MediaMTX to run (`runOnInit`, `runOnDemand`, and the like), from its program and arguments. MediaMTX
//! splits a command as a POSIX shell would, on every platform, so each is single-quoted: a path with a space in it,
//! such as the desktop app's data under `Application Support`, stays one argument. It lives with the binaries in core,
//! since the moq CLI's publish command is one.

pub use ctv_agent_core::binaries::manifests::mediamtx_command;
