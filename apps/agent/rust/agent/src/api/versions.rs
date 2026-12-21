//! Which version of an operation a request is for, as `@conservationtv/versioned-api/server`'s `OperationRouter`
//! selects it: every version of an operation shares its method and path, and the `Operation-Version` header names one.
//! Without it, the latest is served; a version the agent doesn't serve is a 412 naming those it does, in the same
//! header, so the client can handshake again (`/operations.json`). The versions served are the agent contract's.

use ctv_agent_contract::api::served;
use http::{HeaderMap, StatusCode};

use super::errors::ApiError;

pub use ctv_agent_contract::document::OPERATION_VERSION_HEADER;

/// One versioned operation, by its ID.
pub struct Operation(pub &'static str);

pub const STATUS_GET: Operation = Operation("status.get");
pub const SYSTEM_GET: Operation = Operation("system.get");
pub const SYSTEM_SPEC: Operation = Operation("system.spec");
pub const CAMERAS_LIST: Operation = Operation("cameras.list");
pub const CAMERAS_STATE_GET: Operation = Operation("cameras.state.get");
pub const CAMERAS_COMMANDS_RUN: Operation = Operation("cameras.commands.run");
pub const CAMERAS_EVENTS: Operation = Operation("cameras.events");
pub const LOGS_LIST: Operation = Operation("logs.list");
pub const LOGS_EVENTS: Operation = Operation("logs.events");
pub const NEIGHBOURS_LIST: Operation = Operation("neighbours.list");
pub const CONFIGURATION_REFRESH: Operation = Operation("configuration.refresh");
pub const ACTIVITY_EVENTS: Operation = Operation("activity.events");

impl Operation {
    /// The version `headers` ask for: the latest without `Operation-Version`.
    pub fn select(&self, headers: &HeaderMap) -> Result<u32, ApiError> {
        let Self(id) = self;
        let served = served(id);
        let latest = *served.last().expect("an operation serves a version");
        let Some(requested) = headers.get(OPERATION_VERSION_HEADER) else {
            return Ok(latest);
        };
        let requested = requested.to_str().unwrap_or_default();
        if let Some(version) = served
            .iter()
            .find(|version| version.to_string() == requested)
        {
            return Ok(*version);
        }
        let served: Vec<String> = served.iter().map(u32::to_string).collect();
        let mut error = ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "operation_version_mismatch",
            format!(
                "{id} is served at version {}, not {requested}",
                served.join(", ")
            ),
        );
        error.served = Some(served.join(","));
        Err(error)
    }
}
