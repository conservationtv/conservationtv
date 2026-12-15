//! A camera model: the hardware a simulator plays, apart from the scene it looks at.
//!
//! The lens (fields of view, focus range, depth of field), whether it pans, tilts and zooms at
//! all, how fast, within which bounds, and where home is. Models are JSON (see `models/` at the
//! repository root); any field left out keeps its default, and the defaults are the simulator's
//! long-standing behaviour. `with_overrides` layers a partial JSON object over a model, which
//! is how one camera adjusts a shared model.
use crate::camera::Optics;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CameraModel {
    pub name: String,
    pub description: String,
    /// The product number the camera reports to discovery and ONVIF, as Axis numbers its
    /// products (the name becomes `AXIS <product>`).
    pub product: String,
    /// Pans, tilts and zooms. A fixed camera rejects those commands and stays at `home`.
    pub ptz: bool,
    /// The lens. `None` keeps the lens the scene's `optics` describe.
    pub lens: Option<Optics>,
    pub pan: PanAxis,
    pub tilt: TiltAxis,
    /// Seconds to travel the whole zoom range, wide to tele.
    pub zoom_seconds: f32,
    /// Seconds to travel the whole focus range, near to far.
    pub focus_seconds: f32,
    /// Where the camera starts, and where `move=home` and a fixed camera point.
    pub home: Home,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PanAxis {
    /// Turns all the way round. Otherwise pan stops at `min_degrees` and `max_degrees`.
    pub continuous: bool,
    pub min_degrees: f32,
    pub max_degrees: f32,
    /// Degrees per second at PTZ speed 100.
    pub max_speed_dps: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TiltAxis {
    /// Degrees below (negative) and above the horizon.
    pub min_degrees: f32,
    pub max_degrees: f32,
    /// Degrees per second at PTZ speed 100.
    pub max_speed_dps: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Home {
    pub pan: f32,
    pub tilt: f32,
    /// 1 (wide) to 9999 (tele).
    pub zoom: f32,
}

impl Default for CameraModel {
    fn default() -> Self {
        Self {
            name: "Default PTZ".into(),
            description: String::new(),
            product: "SIM-PTZ".into(),
            ptz: true,
            lens: None,
            pan: PanAxis::default(),
            tilt: TiltAxis::default(),
            zoom_seconds: 9998. / 3000.,
            focus_seconds: 2.5,
            home: Home::default(),
        }
    }
}

impl Default for PanAxis {
    fn default() -> Self {
        Self {
            continuous: true,
            min_degrees: -180.,
            max_degrees: 180.,
            max_speed_dps: 90.,
        }
    }
}

impl Default for TiltAxis {
    fn default() -> Self {
        Self {
            min_degrees: -89.,
            max_degrees: 89.,
            max_speed_dps: 60.,
        }
    }
}

impl Default for Home {
    fn default() -> Self {
        Self {
            pan: 0.,
            tilt: 0.,
            zoom: 1.,
        }
    }
}

impl CameraModel {
    /// Reads and validates a model from JSON.
    pub fn from_json(json: &str) -> Result<Self> {
        let model: Self = serde_json::from_str(json).context("Read camera model")?;
        model.validate()?;
        Ok(model)
    }

    /// This model with `overrides` (a partial model, as JSON) laid over it, validated.
    pub fn with_overrides(&self, overrides: &Value) -> Result<Self> {
        let mut value = serde_json::to_value(self)?;
        merge(&mut value, overrides);
        let model: Self = serde_json::from_value(value).context("Apply camera overrides")?;
        model.validate()?;
        Ok(model)
    }

    pub fn validate(&self) -> Result<()> {
        if let Some(lens) = self.lens {
            lens.validate()?;
        }
        let finite = [
            self.pan.min_degrees,
            self.pan.max_degrees,
            self.pan.max_speed_dps,
            self.tilt.min_degrees,
            self.tilt.max_degrees,
            self.tilt.max_speed_dps,
            self.zoom_seconds,
            self.focus_seconds,
            self.home.pan,
            self.home.tilt,
            self.home.zoom,
        ];
        ensure!(
            finite.iter().all(|v| v.is_finite()),
            "Camera model values must be finite numbers"
        );
        ensure!(
            self.continuous_pan()
                || (-180. <= self.pan.min_degrees
                    && self.pan.min_degrees < self.pan.max_degrees
                    && self.pan.max_degrees <= 180.),
            "Pan limits must satisfy -180 <= min < max <= 180"
        );
        ensure!(
            -89. <= self.tilt.min_degrees
                && self.tilt.min_degrees < self.tilt.max_degrees
                && self.tilt.max_degrees <= 89.,
            "Tilt limits must satisfy -89 <= min < max <= 89"
        );
        ensure!(
            (0.1..=1000.).contains(&self.pan.max_speed_dps)
                && (0.1..=1000.).contains(&self.tilt.max_speed_dps),
            "Maximum pan and tilt speeds must be 0.1..1000 degrees per second"
        );
        ensure!(
            (0.05..=60.).contains(&self.zoom_seconds) && (0.05..=60.).contains(&self.focus_seconds),
            "Zoom and focus travel times must be 0.05..60 seconds"
        );
        ensure!(
            self.pan_contains(self.home.pan),
            "Home pan must lie within the pan limits"
        );
        ensure!(
            (self.tilt.min_degrees..=self.tilt.max_degrees).contains(&self.home.tilt),
            "Home tilt must lie within the tilt limits"
        );
        ensure!(
            (1. ..=9999.).contains(&self.home.zoom),
            "Home zoom must be 1..9999"
        );
        ensure!(
            !self.product.is_empty()
                && self.product.len() <= 32
                && self
                    .product
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)),
            "Product number must be 1..32 letters, digits, '-', '_' or '.'"
        );
        Ok(())
    }

    /// Whether pan turns all the way round (a full -180..180 range counts too).
    pub fn continuous_pan(&self) -> bool {
        self.pan.continuous
    }

    /// `pan` brought within the limits: wrapped for continuous pan, else clamped.
    pub fn clamp_pan(&self, pan: f32) -> f32 {
        if self.continuous_pan() {
            crate::camera::wrap(pan)
        } else {
            pan.clamp(self.pan.min_degrees, self.pan.max_degrees)
        }
    }

    pub fn pan_contains(&self, pan: f32) -> bool {
        self.continuous_pan() || (self.pan.min_degrees..=self.pan.max_degrees).contains(&pan)
    }
}

/// Lays `patch` over `base`: objects merge key by key, anything else replaces.
fn merge(base: &mut Value, patch: &Value) {
    match (base, patch) {
        (Value::Object(base), Value::Object(patch)) => {
            for (k, v) in patch {
                match base.get_mut(k) {
                    Some(existing) if existing.is_object() && v.is_object() => merge(existing, v),
                    _ => {
                        base.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (base, patch) => *base = patch.clone(),
    }
}
