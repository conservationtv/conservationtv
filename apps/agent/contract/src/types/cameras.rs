//! The agent's cameras, controlled by the contract every kind of camera shares: what each can do (`cameras.list`),
//! where it points (`cameras.state.get`, `cameras.events`), and the commands it takes (`cameras.commands.run`).

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::{Describe, literal};

/// A UUID as Zod's `z.uuid()` takes one: hyphenated, of an RFC 9562 version (1 to 8) and variant, or the nil or max
/// UUID.
pub const UUID_PATTERN: &str = "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$";

/// Whether `id` is a UUID [`UUID_PATTERN`] takes.
pub fn is_uuid(id: &str) -> bool {
    if id == "00000000-0000-0000-0000-000000000000" || id == "ffffffff-ffff-ffff-ffff-ffffffffffff"
    {
        return true;
    }
    let bytes = id.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    let hyphens = [8, 13, 18, 23];
    let shaped = bytes.iter().enumerate().all(|(index, byte)| {
        if hyphens.contains(&index) {
            *byte == b'-'
        } else {
            byte.is_ascii_hexdigit()
        }
    });
    shaped
        && (b'1'..=b'8').contains(&bytes[14])
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

/// The camera a route is about: its path parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct CameraParams {
    #[schema(format = "uuid", pattern = UUID_PATTERN, description = "The camera.")]
    pub camera_id: String,
}

/// `cameras.list`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Describe)]
pub struct CameraList {
    pub cameras: Vec<Camera>,
}

/// A camera the agent controls, by its ID in the studio, with what it can do: null while it has not answered.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct Camera {
    pub id: String,
    pub capabilities: Option<Capabilities>,
}

/// What a camera can do.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct Capabilities {
    /// The moves it takes: none for a camera that cannot move.
    pub moves: Vec<Move>,
    pub zoom: bool,
    pub focus: bool,
    pub options: Vec<CameraOption>,
    pub actions: Vec<CameraAction>,
    /// How far it pans, in degrees.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pan: Option<Range>,
    /// How far it tilts, in degrees.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt: Option<Range>,
}

/// A kind of move a camera takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum Move {
    Absolute,
    Relative,
    Point,
    Region,
    Continuous,
}

/// An option a camera has, and the values it takes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct CameraOption {
    pub key: String,
    pub label: String,
    pub values: Vec<String>,
}

/// An action a camera runs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct CameraAction {
    pub name: String,
    pub label: String,
}

/// From `min` to `max`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Describe)]
pub struct Range {
    pub min: f64,
    pub max: f64,
}

/// `cameras.state.get`, and each of `cameras.events`'s `state` events: where a camera points, and who holds it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct CameraState {
    pub position: Position,
    /// What each of its options is set to.
    pub options: IndexMap<String, String>,
    /// The peer at its controls, or null.
    pub holder: Option<Holder>,
    pub observed_at: String,
}

/// Where a camera points on each axis it has: `pan` and `tilt` in degrees, `zoom` and `focus` as fractions of its range.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, Describe)]
pub struct Position {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pan: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zoom: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus: Option<f64>,
}

/// Who is at a camera's controls, and until when unless they go on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct Holder {
    pub peer: String,
    pub expires_at: String,
}

/// `cameras.commands.run`'s body.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(deny_unknown_fields)]
#[schema(strict)]
pub struct RunCommand {
    #[schema(
        description = "A command, by `kind`: `moveTo` a position, `moveBy` an offset, `moveToPoint` or `moveToRegion` of the picture, `drive` at a velocity on each axis (repeated while it should keep moving), `stop`, `configure` one of its options, or `run` one of its actions."
    )]
    pub command: CameraCommand,
}

/// A command, by `kind`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(untagged)]
#[schema(one_of)]
pub enum CameraCommand {
    MoveTo(MoveTo),
    MoveBy(MoveBy),
    MoveToPoint(MoveToPoint),
    MoveToRegion(MoveToRegion),
    Drive(Drive),
    Stop(Stop),
    Configure(Configure),
    Run(Run),
}

literal!(pub MoveToKind = "moveTo");
literal!(pub MoveByKind = "moveBy");
literal!(pub MoveToPointKind = "moveToPoint");
literal!(pub MoveToRegionKind = "moveToRegion");
literal!(pub DriveKind = "drive");
literal!(pub StopKind = "stop");
literal!(pub ConfigureKind = "configure");
literal!(pub RunKind = "run");

/// Move to a position: `pan` and `tilt` in degrees, `zoom` and `focus` as fractions of the camera's range.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(deny_unknown_fields)]
#[schema(strict)]
pub struct MoveTo {
    pub kind: MoveToKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = -360, maximum = 360)]
    pub pan: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = -360, maximum = 360)]
    pub tilt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 0, maximum = 1)]
    pub zoom: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 0, maximum = 1)]
    pub focus: Option<f64>,
}

/// Move by an offset: `pan` and `tilt` in degrees, `zoom` as a fraction of the camera's range.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(deny_unknown_fields)]
#[schema(strict)]
pub struct MoveBy {
    pub kind: MoveByKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = -360, maximum = 360)]
    pub pan: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = -360, maximum = 360)]
    pub tilt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = -1, maximum = 1)]
    pub zoom: Option<f64>,
}

/// Point at a point of the picture, as fractions of its width and height.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(deny_unknown_fields)]
#[schema(strict)]
pub struct MoveToPoint {
    pub kind: MoveToPointKind,
    #[schema(minimum = 0, maximum = 1)]
    pub x: f64,
    #[schema(minimum = 0, maximum = 1)]
    pub y: f64,
}

/// Show a region of the picture, as fractions of its width and height.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(deny_unknown_fields)]
#[schema(strict)]
pub struct MoveToRegion {
    pub kind: MoveToRegionKind,
    #[schema(minimum = 0, maximum = 1)]
    pub x: f64,
    #[schema(minimum = 0, maximum = 1)]
    pub y: f64,
    #[schema(exclusive_minimum = 0, maximum = 1)]
    pub width: f64,
    #[schema(exclusive_minimum = 0, maximum = 1)]
    pub height: f64,
}

/// Move at a velocity on each axis, from -1 to 1: repeated while it should keep moving.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(deny_unknown_fields)]
#[schema(strict)]
pub struct Drive {
    pub kind: DriveKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = -1, maximum = 1)]
    pub pan: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = -1, maximum = 1)]
    pub tilt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = -1, maximum = 1)]
    pub zoom: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = -1, maximum = 1)]
    pub focus: Option<f64>,
}

/// Stop moving.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(deny_unknown_fields)]
#[schema(strict)]
pub struct Stop {
    pub kind: StopKind,
}

/// Set one of the camera's options.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(deny_unknown_fields)]
#[schema(strict)]
pub struct Configure {
    pub kind: ConfigureKind,
    #[schema(min_length = 1, max_length = 120)]
    pub key: String,
    #[schema(max_length = 120)]
    pub value: String,
}

/// Run one of the camera's actions.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(deny_unknown_fields)]
#[schema(strict)]
pub struct Run {
    pub kind: RunKind,
    #[schema(min_length = 1, max_length = 120)]
    pub action: String,
}
