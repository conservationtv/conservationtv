//! The agent's cameras, controlled by the contract every kind of camera shares: what each can do, where it points, and
//! the commands it takes. Any peer the agent serves may look; a command needs a grant the studio API signed for the
//! peer sending it, presented in the `Camera-Grant` header, which says what may be done to which camera.
//!
//! The routes call the agent's camera control through [`CameraApi`], which the cameras crate's control implements
//! (system.rs wires it): the grant is checked there, against the agent's identity and the peer.

use async_trait::async_trait;
use axum::Extension;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use conservationtv_schema::cameras::CAMERA_GRANT_HEADER;
use ctv_agent_contract::types::cameras::{
    CameraCommand, CameraList, CameraState, RunCommand, is_uuid,
};
use ctv_agent_contract::validate::{Issues, Path as At, check};
use futures_util::StreamExt;
use futures_util::stream::BoxStream;
use http::{HeaderMap, StatusCode};

use crate::api::ApiState;
use crate::api::errors::ApiError;
use crate::api::event_stream::{ServerSentEvent, event_stream};
use crate::api::json;
use crate::api::routes::no_store;
use crate::api::validation::json_body;
use crate::api::versions::{CAMERAS_COMMANDS_RUN, CAMERAS_EVENTS, CAMERAS_LIST, CAMERAS_STATE_GET};

/// What the camera routes turn away, each answered with its code and status.
#[derive(Debug, thiserror::Error)]
pub enum CameraError {
    /// The agent controls no such camera: it is not one of its cameras, or not enabled (404 `not_found`).
    #[error("{0}")]
    UnknownCamera(String),
    /// No grant was presented, or it does not admit this command to this camera from this peer (403).
    #[error("{0}")]
    GrantRefused(String),
    /// Someone else is at the camera's controls (409).
    #[error("{0}")]
    CameraHeld(String),
    /// The camera cannot do that (422).
    #[error("{0}")]
    UnsupportedCommand(String),
    /// The camera did not answer, or refused (502).
    #[error("{0}")]
    CameraFailed(String),
    /// Anything else: a 500, logged.
    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

impl From<CameraError> for ApiError {
    fn from(error: CameraError) -> Self {
        let (status, code) = match &error {
            CameraError::UnknownCamera(_) => (StatusCode::NOT_FOUND, "not_found"),
            CameraError::GrantRefused(_) => (StatusCode::FORBIDDEN, "grant_refused"),
            CameraError::CameraHeld(_) => (StatusCode::CONFLICT, "camera_held"),
            CameraError::UnsupportedCommand(_) => {
                (StatusCode::UNPROCESSABLE_ENTITY, "unsupported_command")
            }
            CameraError::CameraFailed(_) => (StatusCode::BAD_GATEWAY, "camera_failed"),
            CameraError::Other(error) => return ApiError::server_error(error),
        };
        ApiError::new(status, code, error.to_string())
    }
}

/// The agent's camera control, as its API calls it, in the contract's types.
#[async_trait]
pub trait CameraApi: Send + Sync {
    /// Each camera the agent controls, with what it can do.
    async fn list(&self) -> Result<Vec<ctv_agent_contract::types::cameras::Camera>, CameraError>;
    /// Where the camera points now, asked of it: its `position`, `options` and `holder`.
    async fn state(&self, camera_id: &str) -> Result<CameraState, CameraError>;
    /// Carries out `command`, if `grant` (the `Camera-Grant` header) admits it to this camera from `peer`.
    async fn run(
        &self,
        camera_id: &str,
        command: CameraCommand,
        grant: Option<&str>,
        peer: &str,
    ) -> Result<(), CameraError>;
    /// The camera's state now, and each time it changes; ends when the camera is no longer controlled here.
    fn watch(&self, camera_id: &str) -> Result<BoxStream<'static, CameraState>, CameraError>;
}

fn control(state: &ApiState) -> Result<&dyn CameraApi, ApiError> {
    state.cameras.as_deref().ok_or_else(|| {
        CameraError::UnknownCamera("The connector controls no cameras".to_owned()).into()
    })
}

/// The camera in the path: a UUID, as the contract's `cameraId` takes one (Zod's `z.uuid()`).
fn camera_id(id: &str) -> Result<&str, ApiError> {
    if is_uuid(id) {
        return Ok(id);
    }
    Err(ApiError::invalid_request("cameraId: Invalid UUID"))
}

/// `cameras.list`.
pub async fn list(State(state): State<ApiState>, headers: HeaderMap) -> Result<Response, ApiError> {
    CAMERAS_LIST.select(&headers)?;
    let cameras = match &state.cameras {
        Some(control) => control.list().await?,
        None => Vec::new(),
    };
    Ok(no_store(CameraList { cameras }))
}

/// `cameras.state.get`.
pub async fn state(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    CAMERAS_STATE_GET.select(&headers)?;
    let id = camera_id(&id)?;
    let camera = control(&state)?.state(id).await?;
    Ok(no_store(camera))
}

/// `cameras.commands.run`.
pub async fn run(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    peer: Option<Extension<iroh_http::PeerInfo>>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let version = CAMERAS_COMMANDS_RUN.select(&headers)?;
    let id = camera_id(&id)?;
    let RunCommand { command } = run_body(version, &headers, &body)?;
    let grant = headers
        .get(CAMERA_GRANT_HEADER)
        .and_then(|value| value.to_str().ok());
    let peer = peer
        .map(|Extension(peer)| peer.endpoint_id.to_string())
        .unwrap_or_default();
    control(&state)?.run(id, command, grant, &peer).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// `cameras.events`: a `state` event at once, and another each time the camera's state changes.
pub async fn events(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    CAMERAS_EVENTS.select(&headers)?;
    let id = camera_id(&id)?;
    let states = control(&state)?.watch(id)?;
    let events = states.map(|camera| ServerSentEvent {
        event: "state",
        data: json::to_string(&camera),
    });
    Ok(event_stream(events))
}

/// The body `cameras.commands.run` takes, checked against the schema its contract publishes and refused with Zod's
/// issues, then read as the contract's type.
fn run_body(version: u32, headers: &HeaderMap, body: &[u8]) -> Result<RunCommand, ApiError> {
    let body = json_body(headers, body)?;
    let schema = ctv_agent_contract::api::body_schema(CAMERAS_COMMANDS_RUN.0, version)
        .expect("cameras.commands.run takes a body");
    let mut issues = Issues::default();
    check(&schema, Some(&body), &At::root(), &mut issues);
    if !issues.is_empty() {
        return Err(ApiError::invalid_request(issues.describe()));
    }
    // What the schema admits, the contract's type reads.
    serde_json::from_value(body)
        .map_err(|error| ApiError::server_error(&anyhow::Error::from(error)))
}
