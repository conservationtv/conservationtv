//! How every failure is answered.

use serde::{Deserialize, Serialize};

use crate::Describe;

/// A failure: its code, such as `not_found`, and what went wrong. The contract's `Error`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ErrorBody {
    pub error: String,
    pub error_description: String,
}
