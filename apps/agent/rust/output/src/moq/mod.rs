//! What the output's moq CLIs (the inputs' `export rtmp`, the previews' `import rtsp`) need of the agent: the sockets
//! it hosts for them, the relays each holds, and keeping what admits them out of their logs.

pub mod peers;
pub mod redact;
pub mod sockets;

pub use redact::Redactor;
pub use sockets::{
    MoqSockets, MoqStatus, PushSocket, RefusalKind, RelayEntry, RenditionSize, SocketUse,
};
