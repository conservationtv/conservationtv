//! The contract cameras are controlled by, whatever kind they are (`@conservationtv/cameras`, contract.ts and
//! settings.ts): what a camera can do (its capabilities), where it points (its position), and the commands it takes. A
//! driver (driver.rs) translates it to one kind of camera; the agent that reaches the camera serves it over iroh, and
//! the studio builds its controls from it. A camera that cannot move is one whose capabilities list no moves: there is
//! no separate kind for it.
//!
//! Units are the contract's, the same for every camera, and each driver converts:
//!
//! - pan, tilt: degrees, pan positive to the right, tilt positive upwards;
//! - zoom, focus: a fraction of the camera's range, 0 (widest, nearest) to 1;
//! - point, region: fractions of the picture, from its top left corner;
//! - drive: a velocity on each axis, -1 to 1, as a fraction of the camera's fastest.
//!
//! Each type here serialises as its TypeScript counterpart does, so the generated SDK types (the agent API's, the
//! studio configuration's, a grant's) convert to and from them through JSON ([`recast`]).

use std::collections::BTreeMap;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

pub use conservationtv_schema::cameras::{CameraAxis, CameraMove};
pub use conservationtv_schema::types::CameraGrantPriority;

/// A value as another type that serialises the same: a generated SDK type as this crate's, or back.
pub fn recast<T: Serialize, U: DeserializeOwned>(value: &T) -> anyhow::Result<U> {
    Ok(serde_json::from_value(serde_json::to_value(value)?)?)
}

/// A value on each axis a camera has: where it points (a position), where to move it (`moveTo`), or how fast to move
/// it (`drive`). An axis left out is one it doesn't have, or isn't told about.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Axes {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pan: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zoom: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus: Option<f64>,
}

impl Axes {
    /// The value on `axis`, if it has one.
    pub fn get(&self, axis: CameraAxis) -> Option<f64> {
        match axis {
            CameraAxis::Pan => self.pan,
            CameraAxis::Tilt => self.tilt,
            CameraAxis::Zoom => self.zoom,
            CameraAxis::Focus => self.focus,
        }
    }

    /// Gives `axis` this value.
    pub fn set(&mut self, axis: CameraAxis, value: Option<f64>) {
        match axis {
            CameraAxis::Pan => self.pan = value,
            CameraAxis::Tilt => self.tilt = value,
            CameraAxis::Zoom => self.zoom = value,
            CameraAxis::Focus => self.focus = value,
        }
    }
}

/// Where a camera points: `pan` and `tilt` in degrees, `zoom` and `focus` as a fraction of its range, each only when
/// the camera has that axis.
pub type CameraPosition = Axes;

/// An offset to move a camera by (`moveBy`): degrees, and a fraction of the zoom's range.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Offset {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pan: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zoom: Option<f64>,
}

/// A point of the picture, as fractions of it from its top left corner.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// A region of the picture, as fractions of it from its top left corner.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Region {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// How far an axis travels, in degrees.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Range {
    pub min: f64,
    pub max: f64,
}

/// Something of the camera's own that is set to one of a few values, such as its IR cut filter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CameraOption {
    pub key: String,
    pub label: String,
    pub values: Vec<String>,
}

/// Something the camera does when asked, with nothing to set, such as running its wiper.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CameraAction {
    pub name: String,
    pub label: String,
}

/// What the camera can do, as it says itself: the `moves` it takes, how far it pans and tilts in degrees, whether it
/// zooms and focuses, the `options` it has with the values each takes, and the `actions` it runs. A camera that cannot
/// move lists no moves. What the studio builds its controls from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CameraCapabilities {
    pub moves: Vec<CameraMove>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pan: Option<Range>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt: Option<Range>,
    pub zoom: bool,
    pub focus: bool,
    pub options: Vec<CameraOption>,
    pub actions: Vec<CameraAction>,
}

impl CameraCapabilities {
    /// A camera with nothing to control: a fixed one, or one whose driver only reads its stream.
    pub fn none() -> Self {
        Self {
            moves: Vec::new(),
            pan: None,
            tilt: None,
            zoom: false,
            focus: false,
            options: Vec::new(),
            actions: Vec::new(),
        }
    }
}

/// What a camera's options are set to now, by key.
pub type CameraOptionValues = BTreeMap<String, String>;

/// One thing a camera is told to do: `moveTo` a position, `moveBy` an offset, `moveToPoint` or `moveToRegion` of the
/// picture, `drive` at a velocity on each axis (repeated while it should keep moving), `stop`, `configure` one of its
/// options, or `run` one of its actions. `drive` keeps the camera moving only while it is repeated: the agent stops a
/// camera whose driver goes quiet, so a lost connection never leaves it turning.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CameraCommand {
    MoveTo(Axes),
    MoveBy(Offset),
    MoveToPoint(Point),
    MoveToRegion(Region),
    Drive(Axes),
    Stop,
    #[serde(rename_all = "camelCase")]
    Configure {
        key: String,
        value: String,
    },
    Run {
        action: String,
    },
}

/// A command's kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandKind {
    MoveTo,
    MoveBy,
    MoveToPoint,
    MoveToRegion,
    Drive,
    Stop,
    Configure,
    Run,
}

impl CameraCommand {
    /// Its kind.
    pub fn kind(&self) -> CommandKind {
        match self {
            Self::MoveTo(_) => CommandKind::MoveTo,
            Self::MoveBy(_) => CommandKind::MoveBy,
            Self::MoveToPoint(_) => CommandKind::MoveToPoint,
            Self::MoveToRegion(_) => CommandKind::MoveToRegion,
            Self::Drive(_) => CommandKind::Drive,
            Self::Stop => CommandKind::Stop,
            Self::Configure { .. } => CommandKind::Configure,
            Self::Run { .. } => CommandKind::Run,
        }
    }

    /// Its kind as the contract names it.
    pub fn kind_name(&self) -> &'static str {
        match self.kind() {
            CommandKind::MoveTo => "moveTo",
            CommandKind::MoveBy => "moveBy",
            CommandKind::MoveToPoint => "moveToPoint",
            CommandKind::MoveToRegion => "moveToRegion",
            CommandKind::Drive => "drive",
            CommandKind::Stop => "stop",
            CommandKind::Configure => "configure",
            CommandKind::Run => "run",
        }
    }

    /// Whether every value is within what the contract allows (the bounds the TypeScript schema checks): why not
    /// otherwise. Deserialising checks only the shape.
    pub fn validate(&self) -> Result<(), String> {
        fn within(name: &str, value: Option<f64>, min: f64, max: f64) -> Result<(), String> {
            match value {
                Some(value) if !(min..=max).contains(&value) => {
                    Err(format!("`{name}` must be from {min} to {max}"))
                }
                _ => Ok(()),
            }
        }
        fn length(name: &str, value: &str, min: usize, max: usize) -> Result<(), String> {
            let count = value.chars().count();
            if count < min || count > max {
                return Err(format!("`{name}` must be {min} to {max} characters"));
            }
            Ok(())
        }
        match self {
            Self::MoveTo(target) => {
                within("pan", target.pan, -360.0, 360.0)?;
                within("tilt", target.tilt, -360.0, 360.0)?;
                within("zoom", target.zoom, 0.0, 1.0)?;
                within("focus", target.focus, 0.0, 1.0)
            }
            Self::MoveBy(offset) => {
                within("pan", offset.pan, -360.0, 360.0)?;
                within("tilt", offset.tilt, -360.0, 360.0)?;
                within("zoom", offset.zoom, -1.0, 1.0)
            }
            Self::MoveToPoint(point) => {
                within("x", Some(point.x), 0.0, 1.0)?;
                within("y", Some(point.y), 0.0, 1.0)
            }
            Self::MoveToRegion(region) => {
                within("x", Some(region.x), 0.0, 1.0)?;
                within("y", Some(region.y), 0.0, 1.0)?;
                let fraction = |value: f64| value > 0.0 && value <= 1.0;
                if !fraction(region.width) || !fraction(region.height) {
                    return Err("`width` and `height` must be above 0 and at most 1".to_owned());
                }
                Ok(())
            }
            Self::Drive(velocity) => {
                for axis in CameraAxis::ALL {
                    within(axis.as_str(), velocity.get(axis), -1.0, 1.0)?;
                }
                Ok(())
            }
            Self::Stop => Ok(()),
            Self::Configure { key, value } => {
                length("key", key, 1, 120)?;
                length("value", value, 0, 120)
            }
            Self::Run { action } => length("action", action, 1, 120),
        }
    }
}

/// The axes a drive moves: those it gives a velocity other than nought.
pub fn driven_axes(velocity: &Axes) -> Vec<CameraAxis> {
    CameraAxis::ALL
        .into_iter()
        .filter(|axis| velocity.get(*axis).unwrap_or(0.0) != 0.0)
        .collect()
}

/// The axes a command takes somewhere of its own, so a drive on them is over once the camera has taken it: those a
/// `moveTo` or a `moveBy` names, and pan and tilt for a point or a region of the picture. A drive on any other axis
/// carries on, as an Axis camera's does: it keeps panning through `zoom=`, `rzoom=` and `focus=`, keeps tilting through
/// `pan=`, and keeps zooming through `pan=`, `center=` and `areazoom=` (checked on an AXIS M5074).
pub fn moved_axes(command: &CameraCommand) -> Vec<CameraAxis> {
    match command {
        CameraCommand::MoveTo(target) => CameraAxis::ALL
            .into_iter()
            .filter(|axis| target.get(*axis).is_some())
            .collect(),
        CameraCommand::MoveBy(offset) => {
            let named = [
                (CameraAxis::Pan, offset.pan),
                (CameraAxis::Tilt, offset.tilt),
                (CameraAxis::Zoom, offset.zoom),
            ];
            named
                .into_iter()
                .filter(|(_, value)| value.is_some())
                .map(|(axis, _)| axis)
                .collect()
        }
        CameraCommand::MoveToPoint(_) | CameraCommand::MoveToRegion(_) => {
            vec![CameraAxis::Pan, CameraAxis::Tilt]
        }
        _ => Vec::new(),
    }
}

/// The move a command needs the camera to take, if it is one.
pub fn move_of(command: &CameraCommand) -> Option<CameraMove> {
    match command {
        CameraCommand::MoveTo(_) => Some(CameraMove::Absolute),
        CameraCommand::MoveBy(_) => Some(CameraMove::Relative),
        CameraCommand::MoveToPoint(_) => Some(CameraMove::Point),
        CameraCommand::MoveToRegion(_) => Some(CameraMove::Region),
        CameraCommand::Drive(_) | CameraCommand::Stop => Some(CameraMove::Continuous),
        CameraCommand::Configure { .. } | CameraCommand::Run { .. } => None,
    }
}

/// How a camera is reached. Kept encrypted by the studio, and never returned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CameraCredentials {
    pub username: String,
    pub password: String,
}

/// An Axis camera, whose RTSP server produces any resolution and bitrate it supports, per request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AxisSettings {
    /// Where its web server is, as its network reaches it, such as `http://192.168.1.10`. Its RTSP server is beside it.
    pub host: String,
    /// Its RTSP server's port (VAPIX `Network.RTSP.Port`), set apart from the web server's on a camera. Default 554.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp_port: Option<f64>,
    /// The resolutions it streams, as VAPIX lists them (`Properties.Image.Resolution`), such as `1280x720`.
    pub resolutions: Vec<String>,
}

/// Any camera with one RTSP stream, which it produces as it is: one picture, and no control.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RtspSettings {
    /// Its stream, without credentials.
    pub url: String,
}

/// What the camera is registered with: its `driver`, and what that driver reads.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "driver", rename_all = "camelCase")]
pub enum CameraSettings {
    Axis(AxisSettings),
    Rtsp(RtspSettings),
}
