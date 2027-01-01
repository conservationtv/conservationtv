//! Whether the agent is up, and from version 2 what its operators should know of how it is running: so far, that sizes
//! it makes are encoded in software, which costs about a core for each size while watched, and which no hardware
//! encoder on the machine would.

use std::collections::BTreeSet;

use axum::extract::State;
use axum::response::Response;
use ctv_agent_contract::types::spec::StreamsSpec;
use ctv_agent_contract::types::status::{
    SoftwareEncoding, StatusOk, StatusV1, StatusV2, StatusWarning,
};
use http::HeaderMap;

use crate::api::ApiState;
use crate::api::errors::ApiError;
use crate::api::routes::no_store;
use crate::api::versions::STATUS_GET;

/// Which H.264 encoder the moq CLI makes sizes with on this machine, as `moq encoder` says.
#[derive(Debug, Clone)]
pub struct EncoderReport {
    /// moq-video's name for it, such as `videotoolbox`, `vaapi` or `openh264`; `None` when none opens.
    pub encoder: Option<String>,
    /// False for openh264, in software, which costs about a core per size watched.
    pub hardware: bool,
}

/// What the gateway's encoder probe has said, once it has: none before.
pub trait EncoderStatus: Send + Sync {
    fn current(&self) -> Option<EncoderReport>;
}

/// What the agent should warn of now, from what it publishes and what its publisher says of its encoder.
/// Whether the agent is up never depends on its spec: one that can't be read as the contract's warns of nothing.
async fn warnings(state: &ApiState) -> Vec<StatusWarning> {
    let Some(report) = state.encoder.as_ref().and_then(|encoder| encoder.current()) else {
        return Vec::new();
    };
    if report.hardware {
        return Vec::new();
    }
    let spec = state.system.spec().await;
    let Some(streams) = spec.get("streams") else {
        return Vec::new();
    };
    let streams = match serde_json::from_value::<StreamsSpec>(streams.clone()) {
        Ok(streams) => streams,
        Err(error) => {
            tracing::warn!(error = %error, "The streams spec isn't the contract's: no status warnings");
            return Vec::new();
        }
    };
    let made: Vec<_> = streams
        .publishers
        .iter()
        .filter(|publisher| {
            publisher
                .sizes
                .as_ref()
                .is_some_and(|sizes| !sizes.transcoded.is_empty())
        })
        .collect();
    if made.is_empty() {
        return Vec::new();
    }
    let sizes: BTreeSet<u64> = made
        .iter()
        .flat_map(|publisher| publisher.sizes.iter().flat_map(|sizes| &sizes.transcoded))
        .map(|size| size.short_side as u64)
        .collect();
    let named: Vec<String> = sizes.iter().rev().map(|size| format!("{size}p")).collect();
    let encoder = report.encoder.as_deref().unwrap_or("no encoder");
    let message = format!(
        "Sizes this connector makes ({}) are encoded in software ({encoder}): about a CPU core for each size while it is \
         watched. This machine has no hardware H.264 encoder the moq CLI can use.",
        named.join(", ")
    );
    let exposure_ids = made
        .iter()
        .map(|publisher| publisher.exposure_id.clone())
        .collect();
    vec![StatusWarning {
        code: SoftwareEncoding,
        message,
        exposure_ids,
    }]
}

/// `status.get`.
pub async fn get(State(state): State<ApiState>, headers: HeaderMap) -> Result<Response, ApiError> {
    Ok(match STATUS_GET.select(&headers)? {
        1 => no_store(StatusV1 { status: StatusOk }),
        _ => no_store(StatusV2 {
            status: StatusOk,
            warnings: warnings(&state).await,
        }),
    })
}
