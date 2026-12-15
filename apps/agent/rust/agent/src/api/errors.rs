//! Every failure renders as `{ error, error_description }`, uncacheable, as `@conservationtv/versioned-api/server`'s
//! error handler renders it: the agent's own failures (its cameras', a refused change) first, then routing, version
//! selection and validation, and finally an opaque 500 logged with its cause.

use axum::response::{IntoResponse, Response};
use ctv_agent_contract::types::error::ErrorBody;
use http::{HeaderValue, StatusCode, header};

use super::json;
use super::versions::OPERATION_VERSION_HEADER;

/// A failure, as the agent API answers it.
#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub description: String,
    /// Served versions, for a version mismatch: sent as `Operation-Version`.
    pub served: Option<String>,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, description: impl Into<String>) -> Self {
        Self {
            status,
            code,
            description: description.into(),
            served: None,
        }
    }

    pub fn not_found(description: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", description)
    }

    pub fn invalid_request(description: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid_request", description)
    }

    /// Anything the agent didn't expect: logged here, said nothing of to the peer.
    pub fn server_error(error: &anyhow::Error) -> Self {
        tracing::error!(error = %format!("{error:#}"), "A request failed unexpectedly");
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "server_error",
            "Unexpected server error",
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = ErrorBody {
            error: self.code.to_owned(),
            error_description: self.description,
        };
        let mut response = (self.status, json::to_string(&body)).into_response();
        let headers = response.headers_mut();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Some(served) = self
            .served
            .and_then(|served| HeaderValue::from_str(&served).ok())
        {
            headers.insert(OPERATION_VERSION_HEADER, served);
        }
        response
    }
}

/// What no route serves, or no method of one does.
pub async fn handle_not_found() -> ApiError {
    ApiError::not_found("Route not found")
}
