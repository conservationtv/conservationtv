//! Asset-backed AXIS-style PTZ simulator: validation, rendering and HTTP hosting.
//! See `Simulator`, `SimulatorConfig`, and `validate_assets` for the embedding API.
pub mod anim;
pub mod assets;
mod audio;
pub mod camera;
pub mod cli;
mod daynight;
mod discovery;
mod events;
mod h264;
mod host;
mod mjpeg;
mod model;
mod onvif;
mod quality;
pub use quality::Quality;
mod render;
mod rtsp;
mod server;
pub mod splat;
mod stream;
mod vapix;
mod video;
use crate::camera::Camera;
pub use assets::{Manifest, ValidationReport};
pub use daynight::{DayNight, IrCutFilter, IrLight};
pub use discovery::{Identity, addresses as discovery_addresses};
pub use host::{Controls, Simulator, SimulatorConfig};
pub use model::{CameraModel, Home, PanAxis, TiltAxis};
pub use render::{DepthOfField, Frame, Renderer, Scene};
use std::sync::{Arc, Mutex};
pub use video::{StreamProfile, Video, validate_profiles};
#[derive(Clone, Default, serde::Serialize)]
pub struct Stats {
    pub quality: Quality,
    pub detail_width: u32,
    frames: u64,
    render_ms: f64,
    pub active_render_ms: f64,
    pub frame_budget_ms: f64,
    pub render_width: usize,
    pub render_height: usize,
    dropped_stream_frames: u64,
    simulation_time: f64,
    /// Video variants clients hold beyond the camera's own output.
    variants: usize,
    /// What draws moving frames: the GPU's name and API, or the CPU.
    pub renderer: String,
}
struct Shared {
    camera: Mutex<Camera>,
    /// The scene's lens, which a model without its own lens uses.
    scene_optics: camera::Optics,
    /// Whether pan, tilt or zoom is moving, for the PTZ Move event.
    moving: tokio::sync::watch::Sender<bool>,
    /// Whether the IR cut filter is in (day mode), for the DayNightVision event.
    day: tokio::sync::watch::Sender<bool>,
    events: events::Sessions,
    /// The MAC and serial number discovery reports.
    identity: discovery::Identity,
    /// The HTTP port, once the listener is bound.
    http_port: std::sync::OnceLock<u16>,
    /// The built-in RTSP server's port, once its listener is bound.
    rtsp_port: std::sync::OnceLock<u16>,
    latest: Mutex<Option<Arc<Latest>>>,
    stats: Mutex<Stats>,
    width: usize,
    height: usize,
    /// The camera's own output, which `stream` and a bare RTSP URL get.
    output: video::Video,
    /// The stream profiles clients may name; changeable while the camera runs.
    profiles: Mutex<Vec<video::StreamProfile>>,
    variants: Arc<video::Variants>,
    /// Send the output, not a refusal, when no variant slot is free.
    serve_output_when_busy: bool,
    /// The depth-of-field improvements settled frames get; changeable while the camera runs.
    depth_of_field: Mutex<render::DepthOfField>,
}

/// Decode and validate every asset, using the same checks as the runtime loader.
pub fn validate_assets(dir: &std::path::Path) -> anyhow::Result<ValidationReport> {
    let report = Scene::load(dir)?.validation_report();
    Scene::validate_detail(dir)?;
    Ok(report)
}

/// The camera's latest output picture. A moving camera's frame is rendered smaller; its stream
/// is enlarged as YUV, and the picture itself only when something reads it (a snapshot, MJPEG,
/// the pixel probe), once.
pub(crate) struct Latest {
    frame: Arc<render::Frame>,
    /// The frame's size and the output size, when they differ.
    enlarge: Option<((usize, usize), (usize, usize))>,
    full: std::sync::OnceLock<Arc<render::Frame>>,
}
impl Latest {
    pub(crate) fn new(
        frame: Arc<render::Frame>,
        enlarge: Option<((usize, usize), (usize, usize))>,
    ) -> Self {
        let full = std::sync::OnceLock::new();
        if enlarge.is_none() {
            let _ = full.set(frame.clone());
        }
        Self {
            frame,
            enlarge,
            full,
        }
    }
    /// The picture at the output size.
    pub(crate) fn full(&self) -> Arc<render::Frame> {
        self.full
            .get_or_init(|| match self.enlarge {
                Some(((fw, fh), (w, h))) => Arc::new(self.frame.resized(fw, fh, w, h)),
                None => self.frame.clone(),
            })
            .clone()
    }
}
