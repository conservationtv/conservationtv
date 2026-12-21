//! The agent API: what peers ask the agent over iroh (iroh/serve.rs). It reads the running system (system/), its
//! camera control, its latest log lines, what it finds on its network and what it is downloading, and nothing else
//! but asking for its configuration again. Every route serves the versions the agent's contracts
//! (apps/agent/contract/contracts) say, selected by the `Operation-Version` header (versions.rs).
//!
//! Every request arrives over iroh, from a peer the QUIC handshake authenticated: iroh-http puts its endpoint ID in the
//! request's extensions (`iroh_http::PeerInfo`).

pub mod errors;
pub mod event_stream;
pub mod json;
pub mod openapi;
pub mod routes;
pub mod validation;
pub mod versions;

use std::sync::Arc;

use axum::Router;
use axum::routing::{get, post};
use ctv_agent_core::binaries::Downloads;
use ctv_agent_core::converge::System;
use ctv_agent_core::reporting::LogTail;
use ctv_agent_discovery::Discovery;

use crate::system::configuration::Refresh;

// What the domain crates implement for the API (system/ wires them in).
#[allow(unused_imports)]
pub use routes::cameras::{CameraApi, CameraError};
#[allow(unused_imports)]
pub use routes::status::{EncoderReport, EncoderStatus};

/// What the agent API's handlers read.
#[derive(Clone)]
pub struct ApiState {
    pub system: System,
    pub logs: LogTail,
    /// The agent's camera control; without it, the agent controls no camera.
    pub cameras: Option<Arc<dyn CameraApi>>,
    /// Which encoder the sizes the agent makes are encoded with, which its status says; without it, nothing is said.
    pub encoder: Option<Arc<dyn EncoderStatus>>,
    /// What the agent finds on its network, swept when asked.
    pub discovery: Arc<Discovery>,
    /// What the agent's binary stores are installing, and what failed lately.
    pub downloads: Downloads,
    /// Has the studio configuration asked for again now.
    pub refresh: Refresh,
}

/// The agent API's routes.
pub fn app(state: ApiState) -> Router {
    Router::new()
        .route("/status", get(routes::status::get))
        .route("/system", get(routes::system::get))
        .route("/system/spec", get(routes::system::spec))
        .route("/cameras", get(routes::cameras::list))
        .route("/cameras/{camera_id}/state", get(routes::cameras::state))
        .route("/cameras/{camera_id}/commands", post(routes::cameras::run))
        .route("/cameras/{camera_id}/events", get(routes::cameras::events))
        .route("/logs", get(routes::logs::list))
        .route("/logs/events", get(routes::logs::events))
        .route("/neighbours", get(routes::neighbours::list))
        .route(
            "/configuration/refresh",
            post(routes::configuration::refresh),
        )
        .route("/activity/events", get(routes::activity::events))
        .route(
            openapi::OPERATION_MANIFEST_PATH,
            get(openapi::operation_manifest),
        )
        .route(
            openapi::PUBLISHED_DOCUMENT_PATH,
            get(openapi::published_document),
        )
        .fallback(errors::handle_not_found)
        .method_not_allowed_fallback(errors::handle_not_found)
        .with_state(state)
}
