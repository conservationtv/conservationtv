//! The agent API's published documents, as `@conservationtv/versioned-api/server`'s `servePublishedDocument` serves
//! them: its OpenAPI bundle at `/openapi.json`, and at `/operations.json` the manifest version-aware clients handshake
//! with. Both are generated from the agent contract (`ctv_agent_contract::document`), the same declarations this
//! agent's routes serve and the committed contracts (apps/agent/contract/contracts) are written from, and written as
//! `JSON.stringify` writes them. Each has a strong entity tag: `no-cache` lets a client keep it but revalidate on every
//! handshake, which an unchanged document answers with a 304 and no body.

use std::sync::LazyLock;

use axum::body::Body;
use axum::response::{IntoResponse, Response};
use ctv_agent_contract::document;
use http::{HeaderMap, HeaderValue, StatusCode, header};
use sha2::{Digest, Sha256};

use super::json;

/// Where the OpenAPI bundle is served.
pub const PUBLISHED_DOCUMENT_PATH: &str = "/openapi.json";
/// Where the operation manifest is served.
pub const OPERATION_MANIFEST_PATH: &str = "/operations.json";

struct Published {
    body: String,
    etag: String,
}

/// The document as `JSON.stringify` writes it: compact, its members in their order.
fn publish(document: &serde_json::Value) -> Published {
    let body = json::to_string(document);
    let digest = hex::encode(Sha256::digest(body.as_bytes()));
    Published {
        body,
        etag: format!("\"{}\"", &digest[..32]),
    }
}

static PUBLISHED_DOCUMENT: LazyLock<Published> = LazyLock::new(|| publish(&document::bundle()));
static OPERATION_MANIFEST: LazyLock<Published> = LazyLock::new(|| publish(&document::manifest()));

/// Whether an `If-None-Match` value names this entity tag, by weak comparison, as RFC 9110 requires for GET.
fn matches(header: Option<&HeaderValue>, etag: &str) -> bool {
    let Some(header) = header.and_then(|value| value.to_str().ok()) else {
        return false;
    };
    if header.trim() == "*" {
        return true;
    }
    header
        .split(',')
        .any(|candidate| candidate.trim().trim_start_matches("W/") == etag)
}

fn serve(published: &Published, headers: &HeaderMap) -> Response {
    let etag = HeaderValue::from_str(&published.etag).expect("an entity tag is a header value");
    let mut response = if matches(headers.get(header::IF_NONE_MATCH), &published.etag) {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let mut response = (StatusCode::OK, Body::from(published.body.clone())).into_response();
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        response
    };
    response.headers_mut().insert(header::ETAG, etag);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
}

pub async fn published_document(headers: HeaderMap) -> Response {
    serve(&PUBLISHED_DOCUMENT, &headers)
}

pub async fn operation_manifest(headers: HeaderMap) -> Response {
    serve(&OPERATION_MANIFEST, &headers)
}
