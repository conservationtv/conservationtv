//! Day and night: the scene's light level, the IR cut filter and the IR illuminator.
//!
//! With the filter in (day mode) the camera sees colour; dimmer light only darkens it. With the
//! filter out (night mode) it sees monochrome near-infrared: what little ambient light there is,
//! plus its own illuminator, which falls off with distance from the camera. `auto` takes the
//! filter out below one light level and puts it back above a higher one, so a level near the
//! switch point doesn't flicker between modes.
//!
//! The picture changes as a pass over the finished frame, using the depth the renderer already
//! has. In full daylight there is no pass at all.
use crate::render::Frame;
use anyhow::{Result, bail};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

/// Below this light level `auto` switches to night; above `DAY_ABOVE` back to day.
pub const NIGHT_BELOW: f32 = 0.2;
pub const DAY_ABOVE: f32 = 0.35;
/// Day-mode pictures darken below this level (exposure runs out); above it they're untouched.
const FULL_EXPOSURE: f32 = 0.5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IrCutFilter {
    /// The filter is in: day mode, colour.
    On,
    /// The filter is out: night mode, monochrome.
    Off,
    /// The camera follows the light.
    Auto,
}

impl IrCutFilter {
    pub fn parse(value: &str) -> Result<Self> {
        Ok(match value {
            "on" => Self::On,
            "off" => Self::Off,
            "auto" => Self::Auto,
            _ => bail!("ircutfilter must be on, off or auto"),
        })
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::On => "on",
            Self::Off => "off",
            Self::Auto => "auto",
        }
    }
}

/// The IR illuminator, `led0` in `lightcontrol.cgi`. An enabled light synchronised with
/// day/night is lit in night mode; switching it on or off by hand ends the synchronisation, as
/// on a camera. A disabled light can't be lit at all.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct IrLight {
    pub enabled: bool,
    pub synchronize_day_night: bool,
    /// Lit by hand (`activateLight`), when not synchronised.
    pub active: bool,
    /// Automatic intensity drives the light at full power; otherwise `intensity` does.
    pub automatic_intensity: bool,
    /// 0–100.
    pub intensity: u8,
}

impl Default for IrLight {
    fn default() -> Self {
        Self {
            enabled: true,
            synchronize_day_night: true,
            active: false,
            automatic_intensity: true,
            intensity: 100,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct DayNight {
    /// The scene's light, 0 (dark) to 1 (full daylight).
    pub light: f32,
    pub ir_cut_filter: IrCutFilter,
    /// Whether the filter is in now: what `auto` decided, or what `on`/`off` forced. Read
    /// back, not set: `update` works it out.
    pub day: bool,
    pub ir_light: IrLight,
}

impl Default for DayNight {
    fn default() -> Self {
        Self {
            light: 1.,
            ir_cut_filter: IrCutFilter::Auto,
            day: true,
            ir_light: IrLight::default(),
        }
    }
}

/// How the pass changes a frame; frames are reused while it stays the same.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Look {
    /// Day mode in poor light: colour scaled by this exposure.
    Dim(f32),
    /// Night mode: ambient gain and illuminator power (0–1).
    Night { ambient: f32, ir: f32 },
}

impl DayNight {
    /// Applies the filter setting and, in `auto`, the light level (with hysteresis).
    pub fn update(&mut self) {
        self.day = match self.ir_cut_filter {
            IrCutFilter::On => true,
            IrCutFilter::Off => false,
            IrCutFilter::Auto if self.day => self.light >= NIGHT_BELOW,
            IrCutFilter::Auto => self.light > DAY_ABOVE,
        };
    }
    pub fn set_light(&mut self, light: f32) -> Result<()> {
        if !light.is_finite() || !(0. ..=1.).contains(&light) {
            bail!("light must be 0..1");
        }
        self.light = light;
        self.update();
        Ok(())
    }
    pub fn set_ir_cut_filter(&mut self, filter: IrCutFilter) {
        self.ir_cut_filter = filter;
        self.update();
    }
    /// Whether the illuminator is lit now.
    pub fn ir_lit(&self) -> bool {
        let l = self.ir_light;
        l.enabled
            && if l.synchronize_day_night {
                !self.day
            } else {
                l.active
            }
    }
    /// The illuminator's power now, 0–1.
    pub fn ir_power(&self) -> f32 {
        match (self.ir_lit(), self.ir_light.automatic_intensity) {
            (false, _) => 0.,
            (true, true) => 1.,
            (true, false) => self.ir_light.intensity as f32 / 100.,
        }
    }
    /// The pass this state needs, or `None` in good daylight.
    pub(crate) fn look(&self) -> Option<Look> {
        if self.day {
            (self.light < FULL_EXPOSURE).then(|| Look::Dim((self.light / FULL_EXPOSURE).powf(0.8)))
        } else {
            // The camera's gain runs high at night, but without the illuminator a dark scene stays
            // dark: just under the switch point it's a dim picture, near zero light nearly black.
            Some(Look::Night {
                ambient: 0.25 * (self.light / NIGHT_BELOW).powi(2),
                ir: self.ir_power(),
            })
        }
    }
}

/// The illuminator's reach at full power, in metres: where it lights a surface half as well as
/// one at the lens. A PTZ's IR typically carries a few tens of metres.
const IR_REACH_M: f32 = 7.;

/// `frame` as the camera sees it under `look`. Noise is a fixed pattern (seeded by pixel), not
/// fresh each frame, so a still night view is still a still frame for the caches and encoders.
pub(crate) fn apply(frame: &Frame, look: Look) -> Frame {
    let linear: [f32; 256] = std::array::from_fn(|i| {
        let c = i as f32 / 255.;
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    });
    const STEPS: usize = 4096;
    let srgb: Vec<u8> = (0..=STEPS)
        .map(|i| {
            let l = i as f32 / STEPS as f32;
            let c = if l <= 0.0031308 {
                l * 12.92
            } else {
                1.055 * l.powf(1. / 2.4) - 0.055
            };
            (c * 255.).round() as u8
        })
        .collect();
    let encode = |l: f32| srgb[(l.clamp(0., 1.) * STEPS as f32) as usize];
    let mut rgb = vec![0u8; frame.rgb.len()];
    rgb.par_chunks_mut(3)
        .zip(frame.rgb.par_chunks(3))
        .zip(frame.depth.par_iter())
        .enumerate()
        .for_each(|(i, ((out, px), depth))| {
            let grain = (hash(i as u32) as f32 / u32::MAX as f32 - 0.5) * 2.;
            match look {
                Look::Dim(exposure) => {
                    let noise = grain * 0.003 * (1. - exposure);
                    for c in 0..3 {
                        out[c] = encode(linear[px[c] as usize] * exposure + noise);
                    }
                }
                Look::Night { ambient, ir } => {
                    // Near-infrared: foliage reflects strongly, so green weighs most.
                    let reflect = 0.25 * linear[px[0] as usize]
                        + 0.55 * linear[px[1] as usize]
                        + 0.2 * linear[px[2] as usize];
                    let reach = IR_REACH_M * ir.sqrt();
                    let lit = if reach > 0. {
                        1.4 * ir / (1. + (depth / reach).powi(2))
                    } else {
                        0.
                    };
                    let gain = ambient + lit;
                    // Grain shows where the gain is high and the signal low.
                    let noise = grain * 0.004 * (1. - gain.min(1.));
                    out.fill(encode(reflect * gain * 1.5 + noise));
                }
            }
        });
    Frame {
        rgb,
        depth: frame.depth.clone(),
        ids: frame.ids.clone(),
        af_distance: frame.af_distance,
        render_ms: frame.render_ms,
        since: None,
    }
}

fn hash(mut x: u32) -> u32 {
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846ca68b);
    x ^ (x >> 16)
}
