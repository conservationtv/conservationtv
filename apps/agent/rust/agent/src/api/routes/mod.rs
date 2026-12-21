//! The agent API's routes, by what they serve.

pub mod activity;
pub mod cameras;
pub mod configuration;
pub mod logs;
pub mod neighbours;
pub mod status;
pub mod system;

use axum::response::{IntoResponse, Response};
use http::{HeaderValue, header};
use serde::Serialize;

use crate::api::json;

/// `body` as JSON (as `JSON.stringify` writes it), never cached: what the agent says now may not be so a moment later.
pub fn no_store(body: impl Serialize) -> Response {
    let mut response = json::to_string(&body).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
