//! The agent's chat: the `chat` key, listening to Twitch for the commands its uses run (docs/chat.md). It ports
//! `apps/agent/core/src/output/chat`.
//!
//! The public surface, for the agent binary:
//!
//! - [`ChatRuntime::new`]`(ctx, effects)`: the `chat` key's runtime. Its spec is the generated
//!   `system_spec_v3::SystemChat`, its status `system_get_v3::SystemChatRuntime`. It calls the studio API through
//!   `ctx.studio`, and carries camera commands through `effects`.
//! - [`ChatEffects`]: what a use does beyond the studio API, which the binary implements: carrying a camera command
//!   the studio API planned to the agent that reaches the camera (the cameras crate's courier).
//! - [`spec`]: the `chat` key's spec, from the device configuration. It is the configuration's `chat` section as it
//!   is, so there are no leases to keep between polls.
//! - [`parse_chat_message`] and [`chat_name`]: reading a line of Twitch's IRC, and a camera's name as chat writes it.

use async_trait::async_trait;
use conservationtv_agent_sdk::versions::system_spec_v3::SystemChat;
use conservationtv_schema::chat::CarryResult;
use conservationtv_studio_sdk::versions::device_configuration_get_v6::DeviceConfiguration;
use conservationtv_studio_sdk::versions::organisations_chat_commands_uses_create_v1::UseCreateV1ResponseCameraCommandsItem;
use ctv_agent_core::Cancel;

mod runtime;
mod twitch;
mod uses;

pub use runtime::ChatRuntime;
pub use twitch::{
    ChatMessage, ChatUser, RECONNECT_MAX_MS, RECONNECT_MIN_MS, backoff_of, parse_chat_message,
};
pub use uses::{CARRY_TIMEOUT, MIN_GAP_MS, SETTLE_TIMEOUT, TELL_TIMEOUT, chat_name};

/// A command for a camera, as the studio API resolved it for a planned use: the agent that reaches the camera (its
/// `publicId`, to dial over iroh, which may be this agent), the camera, the command, and the grant that admits exactly
/// it there once.
pub type CarriedCommand = UseCreateV1ResponseCameraCommandsItem;

/// What the uses of chat commands do beyond the studio API, which the agent binary provides.
#[async_trait]
pub trait ChatEffects: Send + Sync + 'static {
    /// Carry out a camera command, here or at the agent it names, as `cameras/courier.ts` does: what came of it, in
    /// the words a use is settled in. Never fails: each failure is one of the results. Once `cancel` fires the command
    /// is given up on, and it should come back promptly as `Unreachable` (whatever reaches the camera didn't answer in
    /// time); a carry that takes longer than the uses wait for is read as that anyway.
    async fn carry(&self, command: CarriedCommand, cancel: Cancel) -> CarryResult;
}

/// The `chat` key's spec: the configuration's `chat` section, as it is; `None` (the key absent) without one.
pub fn spec(configuration: &DeviceConfiguration) -> anyhow::Result<Option<SystemChat>> {
    let Some(chat) = &configuration.chat else {
        return Ok(None);
    };
    let value = serde_json::to_value(chat)?;
    Ok(Some(serde_json::from_value(value)?))
}

/// Epoch milliseconds, now.
pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
