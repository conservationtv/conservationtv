//! The agent API: every operation the agent serves, at each version, in the order the TypeScript agent registered
//! them. Every version of an operation shares its method and path; the `Operation-Version` header selects one, and
//! without it the latest is served.
//!
//! Every request arrives over iroh, from a peer the QUIC handshake authenticated. Any peer the agent serves may read its
//! status, its runtimes, its cameras and its logs; a camera command needs a grant the studio API signed for the peer
//! sending it, in the `Camera-Grant` header.

use serde_json::Value;

use crate::Describe;
use crate::Side;
use crate::types::cameras::{CameraList, CameraParams, CameraState, RunCommand};
use crate::types::logs::{LogList, LogsQuery};
use crate::types::neighbours::NeighbourList;
use crate::types::spec::{SystemSpecV1, SystemSpecV2, SystemSpecV3};
use crate::types::status::{StatusV1, StatusV2};
use crate::types::system::{SystemStatusV1, SystemStatusV2, SystemStatusV3, SystemStatusV4};

/// A type's schema, on the side asked for.
pub type Schema = fn(Side) -> Value;

/// What a response carries.
pub enum Content {
    /// A JSON body of this type.
    Json(Schema),
    /// A `text/event-stream`, whose events the operation's description says.
    EventStream,
    /// A failure (`Error`).
    Error,
    /// Nothing.
    Empty,
}

/// One response an operation may answer with.
pub struct Response {
    pub status: u16,
    pub description: &'static str,
    pub content: Content,
}

/// One version of one operation.
pub struct Operation {
    pub id: &'static str,
    pub version: u32,
    /// Lowercase, as OpenAPI keys it.
    pub method: &'static str,
    /// As OpenAPI writes it: `/cameras/{cameraId}/state`.
    pub path: &'static str,
    pub summary: &'static str,
    pub description: Option<&'static str>,
    /// The path's parameters, as an object.
    pub params: Option<Schema>,
    /// The query's parameters, as an object.
    pub query: Option<Schema>,
    /// The JSON body it takes.
    pub body: Option<Schema>,
    pub responses: &'static [Response],
}

// How each failure the agent answers with is described.
pub const INVALID_REQUEST: &str = "The request is malformed";
pub const UNKNOWN_CAMERA: &str =
    "The agent controls no such camera: it is not one of its cameras, or not enabled";
pub const GRANT_REFUSED: &str =
    "No grant was presented, or it does not admit this command to this camera from this peer";
pub const CAMERA_HELD: &str = "Someone else is at the camera's controls";
pub const UNSUPPORTED_COMMAND: &str = "The camera cannot do that";
pub const CAMERA_FAILED: &str = "The camera did not answer, or refused";
pub const VERSION_MISMATCH: &str = "The selected operation version is not served";

const fn json(status: u16, description: &'static str, schema: Schema) -> Response {
    Response {
        status,
        description,
        content: Content::Json(schema),
    }
}

const fn error(status: u16, description: &'static str) -> Response {
    Response {
        status,
        description,
        content: Content::Error,
    }
}

const EVENTS: Response = Response {
    status: 200,
    description: "The events",
    content: Content::EventStream,
};

const fn get(id: &'static str, version: u32, path: &'static str) -> Operation {
    Operation {
        id,
        version,
        method: "get",
        path,
        summary: "",
        description: None,
        params: None,
        query: None,
        body: None,
        responses: &[],
    }
}

const STATUS_SUMMARY: &str = "Read the agent status";
const SYSTEM_SUMMARY: &str = "Read the agent's runtimes";
const SYSTEM_STATUS: &str = "Every runtime's status";
const SPEC_SUMMARY: &str = "Read the agent's currently defined spec";
const SPEC_STATUS: &str = "The current system specification";

/// Every operation, at every version the agent serves.
pub static OPERATIONS: &[Operation] = &[
    Operation {
        summary: STATUS_SUMMARY,
        description: Some("Whether the agent is up and serving requests."),
        responses: &[
            json(
                200,
                "The agent is serving requests",
                <StatusV1 as Describe>::describe,
            ),
            error(412, VERSION_MISMATCH),
        ],
        ..get("status.get", 1, "/status")
    },
    Operation {
        summary: STATUS_SUMMARY,
        description: Some(
            "Whether the agent is up and serving requests, and what its operators should know of how it is running (`warnings`): `software_encoding` when sizes it makes for exposures (`exposureIds`) are encoded in software, about a CPU core for each size while it is watched, since the machine has no hardware H.264 encoder its publisher can use.",
        ),
        responses: &[
            json(
                200,
                "The agent is serving requests",
                <StatusV2 as Describe>::describe,
            ),
            error(412, VERSION_MISMATCH),
        ],
        ..get("status.get", 2, "/status")
    },
    Operation {
        summary: SYSTEM_SUMMARY,
        description: Some(
            "Each runtime's live status, and whether it has accepted its latest spec. Live, never stored: after a restart it is rebuilt from the runtimes.",
        ),
        responses: &[
            json(200, SYSTEM_STATUS, <SystemStatusV1 as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("system.get", 1, "/system")
    },
    Operation {
        summary: SYSTEM_SUMMARY,
        description: Some(
            "Each runtime's live status, and whether it has accepted its latest spec. Live, never stored: after a restart it is rebuilt from the runtimes. From this version, with `probes`: the cameras it asks whether they are there.",
        ),
        responses: &[
            json(200, SYSTEM_STATUS, <SystemStatusV2 as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("system.get", 2, "/system")
    },
    Operation {
        summary: SYSTEM_SUMMARY,
        description: Some(
            "Each runtime's live status, and whether it has accepted its latest spec. Live, never stored: after a restart it is rebuilt from the runtimes. From this version, with `cameras`, the cameras it controls and who holds each; `chat`, the chat it listens to for commands; and `peers`, how many devices it serves.",
        ),
        responses: &[
            json(200, SYSTEM_STATUS, <SystemStatusV3 as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("system.get", 3, "/system")
    },
    Operation {
        summary: SYSTEM_SUMMARY,
        description: Some(
            "Each runtime's live status, and whether it has accepted its latest spec. Live, never stored: after a restart it is rebuilt from the runtimes. From this version, the show's `layers`: for each, the newest revision the agent received from the show (`received`), the newest its renderer was sent (`desired`) and drew (`settled`), since when it has drawn an older one than received (`behindSince`), the sources it waits on (`waiting`) and those that failed (`sourceErrors`); and the show's `behind` phase, while a layer has been behind for longer than a change takes to draw, which earlier versions report as `synchronising`.",
        ),
        responses: &[
            json(200, SYSTEM_STATUS, <SystemStatusV4 as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("system.get", 4, "/system")
    },
    Operation {
        summary: SPEC_SUMMARY,
        description: None,
        responses: &[
            json(200, SPEC_STATUS, <SystemSpecV1 as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("system.spec", 1, "/system/spec")
    },
    Operation {
        summary: SPEC_SUMMARY,
        description: Some(
            "From this version, with `probes`: the cameras it asks whether they are there.",
        ),
        responses: &[
            json(200, SPEC_STATUS, <SystemSpecV2 as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("system.spec", 2, "/system/spec")
    },
    Operation {
        summary: SPEC_SUMMARY,
        description: Some(
            "With `probes`: the cameras it asks whether they are there. From this version an exposure is one path: no path names a rendition, and each of `streams`'s `publishers` names the one `path` it publishes; and `relayTraffic` names the exposures it covers without publishing them, which it watches on the relay (`watched`); and `show` names the show's `layers` stacked in OBS, bottom first.",
        ),
        responses: &[
            json(200, SPEC_STATUS, <SystemSpecV3 as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("system.spec", 3, "/system/spec")
    },
    Operation {
        summary: "List the cameras the agent controls",
        description: Some(
            "Each camera the studio gave the agent that is `enabled`, by its ID there, with its `capabilities`: the `moves` it takes, how far it pans and tilts in degrees, whether it zooms and focuses, the `options` it has with the values each takes, and the `actions` it runs. A camera that cannot move lists no moves. `capabilities` is null while the camera has not answered.",
        ),
        responses: &[
            json(200, "The cameras", <CameraList as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("cameras.list", 1, "/cameras")
    },
    Operation {
        summary: "Read where a camera points",
        description: Some(
            "Asked of the camera now: its `position` on each axis it has (`pan` and `tilt` in degrees, `zoom` and `focus` as fractions of its range), what its `options` are set to, and its `holder`, the peer at its controls and until when unless they go on, or null.",
        ),
        params: Some(<CameraParams as Describe>::describe),
        responses: &[
            json(
                200,
                "The camera's state",
                <CameraState as Describe>::describe,
            ),
            error(400, INVALID_REQUEST),
            error(404, UNKNOWN_CAMERA),
            error(412, VERSION_MISMATCH),
            error(502, CAMERA_FAILED),
        ],
        ..get("cameras.state.get", 1, "/cameras/{cameraId}/state")
    },
    Operation {
        method: "post",
        summary: "Send a camera a command",
        description: Some(
            "Carries out one `command` its grant admits. The grant, in the `Camera-Grant` header, is a JWT the studio API signed with this agent's identity, for this agent, to the peer sending it: `grant_refused` (403) without one, or when it is another device's, another camera's, expired, admits only a different command, or admits one command and has been used. A person's grant admits any command while it lasts, and takes the camera for a few seconds after each: `camera_held` (409) turns away automation, such as a chat command, while someone else holds it. `drive` keeps the camera moving only while it is repeated: the agent stops a camera that isn't driven again within a second or so. `unsupported_command` (422) for a move the camera's capabilities don't list, and `camera_failed` (502) when the camera doesn't answer or refuses.",
        ),
        params: Some(<CameraParams as Describe>::describe),
        body: Some(<RunCommand as Describe>::describe),
        responses: &[
            Response {
                status: 204,
                description: "Done",
                content: Content::Empty,
            },
            error(400, INVALID_REQUEST),
            error(403, GRANT_REFUSED),
            error(404, UNKNOWN_CAMERA),
            error(409, CAMERA_HELD),
            error(412, VERSION_MISMATCH),
            error(422, UNSUPPORTED_COMMAND),
            error(502, CAMERA_FAILED),
        ],
        ..get("cameras.commands.run", 1, "/cameras/{cameraId}/commands")
    },
    Operation {
        summary: "Follow a camera's state",
        description: Some(
            "A `text/event-stream` of the camera’s state, as `cameras.state.get` gives it: a `state` event at once, and another each time its position, its options or its holder changes, with a `ping` when nothing has for a while. The stream ends after ten minutes, or when the camera is no longer controlled here: ask again to keep following.",
        ),
        params: Some(<CameraParams as Describe>::describe),
        responses: &[
            EVENTS,
            error(400, INVALID_REQUEST),
            error(404, UNKNOWN_CAMERA),
            error(412, VERSION_MISMATCH),
        ],
        ..get("cameras.events", 1, "/cameras/{cameraId}/events")
    },
    Operation {
        summary: "Read the agent's latest log lines",
        description: Some(
            "The lines the agent has logged, oldest first, up to the last thousand, each with its `sequence` number: one more than the line before. With `run` and `after`, only the lines after that one. Sequence numbers start again when the agent does: `run` names the ones these are, and a `run` that is not the current one is ignored, with every line kept given instead.",
        ),
        query: Some(<LogsQuery as Describe>::describe),
        responses: &[
            json(200, "The lines", <LogList as Describe>::describe),
            error(400, INVALID_REQUEST),
            error(412, VERSION_MISMATCH),
        ],
        ..get("logs.list", 1, "/logs")
    },
    Operation {
        summary: "Follow the agent's log lines",
        description: Some(
            "A `text/event-stream` of the agent’s log lines, each a `lines` event with the data `logs.list` answers (`{\"run\": …, \"lines\": […]}`): first one with every line kept, as `logs.list` would give them (perhaps none), then one for each line as it is logged, with a `ping` when nothing has been for a while. The stream ends after ten minutes: ask again with the `run` and the last `sequence` heard as `after` to carry on without hearing a line twice. A `run` other than the one asked about means the agent started again: its lines start over.",
        ),
        query: Some(<LogsQuery as Describe>::describe),
        responses: &[
            EVENTS,
            error(400, INVALID_REQUEST),
            error(412, VERSION_MISMATCH),
        ],
        ..get("logs.events", 1, "/logs/events")
    },
    Operation {
        summary: "List the devices the agent finds on its network",
        description: Some(
            "What answers the agent on its network, for now Axis cameras, found by Bonjour (`_axis-video._tcp`), UPnP (an SSDP search, then each device's description) and WS-Discovery (an ONVIF probe), merged by the `address` each answered from. Unless it just did, the agent listens for a few seconds before answering. Each device heard in the last few minutes is listed, with when it last was (`seenAt`), and what it says of itself: its `webUrl`, `hostname`, `name`, `model`, `serialNumber` and `rtspPort`, as far as it says them. Its RTSP port is asked of each device WS-Discovery finds, by ONVIF's `GetNetworkProtocols` without credentials, which most Axis cameras refuse. A device the agent cannot reach by multicast, such as one on another subnet, or any while the agent runs in a container without the host's network, isn't found.",
        ),
        responses: &[
            json(200, "The devices", <NeighbourList as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("neighbours.list", 1, "/neighbours")
    },
];

/// The versions of `id` the agent serves, ascending.
pub fn served(id: &str) -> Vec<u32> {
    let mut versions: Vec<u32> = OPERATIONS
        .iter()
        .filter(|operation| operation.id == id)
        .map(|operation| operation.version)
        .collect();
    versions.sort_unstable();
    versions
}

/// The schema `operation` checks its body against, as the contract publishes it.
pub fn body_schema(id: &str, version: u32) -> Option<Value> {
    OPERATIONS
        .iter()
        .find(|operation| operation.id == id && operation.version == version)
        .and_then(|operation| operation.body)
        .map(|schema| schema(Side::Input))
}
