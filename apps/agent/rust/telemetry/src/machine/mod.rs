//! The machine the agent runs on: the `machine` key, which every agent runs, sampling the machine ([`runtime`]) and
//! reporting where on its network it can be reached ([`addresses`]), with its clock against its time service
//! ([`clock`]) and the memory it can give programs ([`memory`]).
//!
//! Choosing a free port for a server about to listen (the TypeScript's machine/ports.ts) lives with the MediaMTXs that
//! need it: [`ports`] is `ctv_mediamtx::ports`.

pub mod addresses;
pub mod clock;
pub mod memory;
pub mod runtime;

pub use ctv_mediamtx::ports;
pub use runtime::MachineRuntime;
