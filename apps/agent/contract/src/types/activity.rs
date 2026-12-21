//! `activity.events`: what the agent is doing, as each `activity` event says it: what it is installing, and its
//! runtimes.

use serde::{Deserialize, Serialize};

use crate::Describe;
use crate::types::downloads::Download;
use crate::types::system::SystemStatusV3;

/// An `activity` event's data: the whole of what the agent is doing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySnapshot {
    /// Each binary the agent is installing now, and each whose install failed in the last five minutes, oldest first.
    pub downloads: Vec<Download>,
    /// Its runtimes, as `system.get` gives them.
    pub system: SystemStatusV3,
}
