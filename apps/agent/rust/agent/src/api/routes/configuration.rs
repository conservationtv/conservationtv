//! `configuration.refresh`: has the agent ask the studio API for its configuration now (system/configuration.rs), so
//! what was just changed there is taken up without waiting for the next ask. Any peer the agent serves may ask: it
//! changes nothing but when the agent asks.

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use http::{HeaderMap, StatusCode};

use crate::api::ApiState;
use crate::api::errors::ApiError;
use crate::api::versions::CONFIGURATION_REFRESH;

/// `configuration.refresh`: answered at once, before the ask is.
pub async fn refresh(
    State(state): State<ApiState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    CONFIGURATION_REFRESH.select(&headers)?;
    state.refresh.now();
    Ok(StatusCode::NO_CONTENT.into_response())
}
