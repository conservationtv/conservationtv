//! `status.get`: whether the agent is up, and from version 2 what its operators should know of how it is running.

use serde::{Deserialize, Serialize};

use crate::{Describe, literal};

literal!(
    /// The one status an agent that answers has.
    pub StatusOk = "ok"
);
literal!(
    /// Sizes the agent makes are encoded in software.
    pub SoftwareEncoding = "software_encoding"
);

/// `status.get` v1.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Describe)]
pub struct StatusV1 {
    pub status: StatusOk,
}

/// `status.get` v2.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Describe)]
pub struct StatusV2 {
    pub status: StatusOk,
    pub warnings: Vec<StatusWarning>,
}

/// Something the agent's operators should know of how it is running.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StatusWarning {
    pub code: SoftwareEncoding,
    pub message: String,
    /// The exposures it concerns.
    pub exposure_ids: Vec<String>,
}
