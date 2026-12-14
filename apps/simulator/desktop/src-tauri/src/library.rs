//! What the app keeps between runs, and finding scene bundles in an imported folder.
//!
//! - `library.json` in the app's data folder: whether cameras are shared on the network, each camera (its bundle
//!   folder, ports and settings) and each kept scan;
//! - `scans/` beside it: a folder per scan, holding the scan file and `cameras/`, a bundle per camera made in it;
//! - `models/` in the app's config folder: the user's camera models and edited built-ins (models.rs).

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::scans::Scan;

/// Where the app keeps things.
#[derive(Clone, Debug)]
pub struct Paths {
    pub data: PathBuf,
    pub config: PathBuf,
}

impl Paths {
    fn library(&self) -> PathBuf {
        self.data.join("library.json")
    }
    pub fn scans(&self) -> PathBuf {
        self.data.join("scans")
    }
    pub fn models(&self) -> PathBuf {
        self.config.join("models")
    }
}

/// Everything `library.json` holds. Fields added later default, so older files still load.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Saved {
    pub share: bool,
    /// The rendering quality of every camera that hasn't one of its own.
    pub quality: axis_simulator::Quality,
    pub cameras: Vec<Entry>,
    pub scans: Vec<Scan>,
}

/// One remembered camera: its bundle folder, the ports it was given, its camera model and this camera's own overrides
/// of that model, its video, its day/night settings, its depth-of-field improvements and the AAC file it loops as
/// audio, if any.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Entry {
    pub folder: PathBuf,
    pub http_port: u16,
    pub rtsp_port: u16,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default)]
    pub overrides: serde_json::Value,
    #[serde(default)]
    pub video: Video,
    #[serde(default)]
    pub daynight: axis_simulator::DayNight,
    #[serde(default)]
    pub audio: Option<PathBuf>,
    #[serde(default)]
    pub depth_of_field: axis_simulator::DepthOfField,
    /// Switched off: kept in the list with its settings and ports, but not started.
    #[serde(default)]
    pub disabled: bool,
}

/// A camera's output, stream profiles, render threads and rendering quality (`None` follows the app's). `profiles: None` is the defaults for the output, so they
/// follow a change of size or rate. `threads` is opt-in: 2 keeps several cameras on one machine; more lets one camera
/// reach a higher rate while it moves.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Video {
    pub width: usize,
    pub height: usize,
    pub fps: u32,
    pub profiles: Option<Vec<axis_simulator::StreamProfile>>,
    pub threads: usize,
    pub quality: Option<axis_simulator::Quality>,
}

impl Default for Video {
    fn default() -> Self {
        // The CLI's defaults.
        Self {
            width: 1280,
            height: 720,
            fps: 30,
            profiles: None,
            threads: DEFAULT_THREADS,
            quality: None,
        }
    }
}

/// Render threads per camera unless one asks for more.
pub const DEFAULT_THREADS: usize = 2;

impl Video {
    /// The profiles the camera serves.
    pub fn profiles(&self) -> Vec<axis_simulator::StreamProfile> {
        self.profiles.clone().unwrap_or_else(|| {
            axis_simulator::StreamProfile::defaults(self.width, self.height, self.fps)
        })
    }
}

fn default_model() -> String {
    crate::models::DEFAULT_ID.into()
}

pub fn load(paths: &Paths) -> Saved {
    let file = paths.library();
    match std::fs::read(&file) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            tracing::warn!(file = %file.display(), %error, "The library can't be read; starting empty");
            Saved::default()
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Saved::default(),
        Err(error) => {
            tracing::warn!(file = %file.display(), %error, "The library can't be read; starting empty");
            Saved::default()
        }
    }
}

/// Writes the library beside itself and swaps it in, so a failed write leaves the last one whole.
pub fn save(paths: &Paths, saved: &Saved) {
    let file = paths.library();
    let write = || -> anyhow::Result<()> {
        std::fs::create_dir_all(&paths.data)?;
        let fresh = file.with_extension("json.tmp");
        std::fs::write(&fresh, serde_json::to_vec_pretty(saved)?)?;
        std::fs::rename(&fresh, &file)?;
        Ok(())
    };
    if let Err(error) = write() {
        tracing::warn!(file = %file.display(), error = %format!("{error:#}"), "The library can't be saved");
    }
}

/// The bundles in `folder`: the folder itself when it holds a `scene.json`, else each direct subfolder that does, in
/// name order.
pub fn bundles(folder: &Path) -> Result<Vec<PathBuf>, String> {
    if folder.join("scene.json").is_file() {
        return Ok(vec![folder.to_path_buf()]);
    }
    let entries = std::fs::read_dir(folder)
        .map_err(|e| format!("Couldn't read {}: {e}", folder.display()))?;
    let mut bundles: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.join("scene.json").is_file())
        .collect();
    bundles.sort();
    if bundles.is_empty() {
        return Err(format!(
            "No scene.json in {} or its subfolders",
            folder.display()
        ));
    }
    Ok(bundles)
}

/// The scene's own `name` from its manifest, if it has one.
pub fn title(folder: &Path) -> Option<String> {
    let json = std::fs::read_to_string(folder.join("scene.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&json).ok()?;
    value.get("name")?.as_str().map(str::to_owned)
}

/// The lens the scene's manifest describes, which a model without its own lens uses.
pub fn scene_optics(folder: &Path) -> axis_simulator::camera::Optics {
    #[derive(Deserialize, Default)]
    struct Manifest {
        #[serde(default)]
        optics: axis_simulator::camera::Optics,
    }
    std::fs::read_to_string(folder.join("scene.json"))
        .ok()
        .and_then(|json| serde_json::from_str::<Manifest>(&json).ok())
        .unwrap_or_default()
        .optics
}
