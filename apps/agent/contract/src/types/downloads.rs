//! The binaries the agent is installing, as `activity.events` tells them, for the studio to say how far along they are.

use serde::{Deserialize, Serialize};

use crate::Describe;

/// One binary being installed, or whose install failed lately.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct Download {
    #[schema(
        description = "The binary, as its release names it: `vignette-native` (the native renderer), `mediamtx` or `moq`."
    )]
    pub name: String,
    #[schema(description = "The release being installed, such as `4.0.1`.")]
    pub version: String,
    #[schema(
        description = "What the install is doing: `downloading` the release, `unpacking` it once its checksum matched, `checking` the executable reports its version and moving it into place; or `failed`, with its `error`."
    )]
    pub stage: DownloadStage,
    #[schema(description = "How much of the release has arrived, in bytes.")]
    pub received_bytes: u64,
    #[schema(
        description = "The release's size in bytes, as its server said it (`Content-Length`): null until it has, or if it didn't."
    )]
    pub total_bytes: Option<u64>,
    #[schema(description = "When the install started.")]
    pub started_at: String,
    #[schema(description = "Why it failed: null unless `stage` is `failed`.")]
    pub error: Option<String>,
}

/// What an install is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum DownloadStage {
    Downloading,
    Unpacking,
    Checking,
    Failed,
}
