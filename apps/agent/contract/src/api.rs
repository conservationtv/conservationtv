//! The agent API: every operation the agent serves, at each version, in the order the TypeScript agent registered
//! them. Every version of an operation shares its method and path; the `Operation-Version` header selects one, and
//! without it the latest is served.
//!
//! Every request arrives over iroh, from a peer the QUIC handshake authenticated. Any peer the agent serves may read its
//! status, its runtimes, its cameras, its logs and what it is doing, and have it ask for its configuration again; a camera
//! command needs a grant the studio API signed for the peer
//! sending it, in the `Camera-Grant` header.

use serde_json::Value;

use crate::Describe;
use crate::Side;
use crate::types::activity::ActivitySnapshot;
use crate::types::cameras::{CameraList, CameraParams, CameraState, RunCommand};
use crate::types::downloads::Download;
use crate::types::logs::{LogList, LogsQuery};
use crate::types::neighbours::NeighbourList;
use crate::types::spec::{SystemSpecV1, SystemSpecV2, SystemSpecV3, SystemSpecV4};
use crate::types::status::{StatusV1, StatusV2};
use crate::types::system::{SystemStatusV1, SystemStatusV2, SystemStatusV3};

/// A type's schema, on the side asked for.
pub type Schema = fn(Side) -> Value;

/// What a response carries.
pub enum Content {
    /// A JSON body of this type.
    Json(Schema),
    /// A `text/event-stream`, whose events the operation's description says.
    EventStream,
    /// A `text/event-stream` whose events' data are named types, as well as said in the operation's description.
    Events(&'static [Event]),
    /// A failure (`Error`).
    Error,
    /// Nothing.
    Empty,
}

/// One kind of event a stream sends, and the type of its data: named in `components.schemas`, with its `parts`, so an
/// SDK can read it.
pub struct Event {
    /// The event's name, as the stream says it (`event: …`).
    pub event: &'static str,
    /// The name its data's type is given.
    pub name: &'static str,
    pub schema: Schema,
    /// The types within it named too: wherever one appears in it, or another of the document's named types does, it
    /// is referred to.
    pub parts: &'static [(&'static str, Schema)],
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
        summary: SPEC_SUMMARY,
        description: Some(
            "With `probes`: the cameras it asks whether they are there. An exposure is one path: no path names a rendition, and each of `streams`'s `publishers` names the one `path` it publishes; and `relayTraffic` names the exposures it covers without publishing them, which it watches on the relay (`watched`); and `show` names the show's `layers` stacked in OBS, bottom first, each with the `transport` its stream is followed by from this version: `sse`, `websocket` or `poll`.",
        ),
        responses: &[
            json(200, SPEC_STATUS, <SystemSpecV4 as Describe>::describe),
            error(412, VERSION_MISMATCH),
        ],
        ..get("system.spec", 4, "/system/spec")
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
    Operation {
        method: "post",
        summary: "Have the agent ask for its configuration now",
        description: Some(
            "The agent asks the studio API for its configuration every 30 seconds; asked this, it asks again at once, so what was just changed there, such as a camera or an output added, is taken up without the wait. Answered before the ask is: whatever it brings shows in `system.get` once applied. Asked again while an ask is in flight, the agent asks once more after it, however many times it was asked. Any peer the agent serves may ask: it changes nothing but when the agent asks.",
        ),
        responses: &[
            Response {
                status: 204,
                description: "The agent will ask",
                content: Content::Empty,
            },
            error(412, VERSION_MISMATCH),
        ],
        ..get("configuration.refresh", 1, "/configuration/refresh")
    },
    Operation {
        summary: "Follow what the agent is doing",
        description: Some(
            "A `text/event-stream` of what the agent is doing, each an `activity` event whose data is the whole of it (`{\"downloads\": […], \"system\": {…}}`): `system`, its runtimes, as `system.get` gives them; and `downloads`, each binary it is installing now, oldest first: the releases its runtimes run, such as the native renderer (`vignette-native`) an output with it needs, MediaMTX (`mediamtx`) and the moq CLI (`moq`), each downloaded, checked against its checksum, unpacked and checked on first use. With its `stage`, how much has arrived (`receivedBytes`) of how much (`totalBytes`, when its server says) and when it started (`startedAt`). An install that failed in the last five minutes is listed too, `failed`, with its `error`, until another of the same release starts; one that was cancelled, because what needed it stopped, isn't. No download is listed while the agent installs nothing: a binary already installed, or in the agent's binary cache, is never downloaded. One event at once, then another when anything in it changes, a quarter of a second apart at most often, and never one the same as the one before, with a `ping` when nothing has changed for a while. A download's progress is told every fifth of a second at most; its stages, and its end, as they come. The stream ends after ten minutes: ask again to keep following.",
        ),
        responses: &[
            Response {
                status: 200,
                description: "The events",
                content: Content::Events(&[Event {
                    event: "activity",
                    name: "ActivitySnapshot",
                    schema: <ActivitySnapshot as Describe>::describe,
                    parts: &[("Download", <Download as Describe>::describe)],
                }]),
            },
            error(412, VERSION_MISMATCH),
        ],
        ..get("activity.events", 1, "/activity/events")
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
