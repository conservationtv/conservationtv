//! Portable scene manifest and path validation. Additional authoring metadata is allowed.
use anyhow::{Context, Result, ensure};
use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
};
type V = [f32; 3];
fn default_origin() -> V {
    [0., 0., 2.5]
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct FaceSpec {
    pub name: String,
    pub forward: V,
    pub up: V,
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct LayerFaceSpec {
    pub name: String,
    pub size: usize,
    pub crop: [usize; 4],
    pub rgba: String,
    pub depth: String,
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct LayerSpec {
    pub name: String,
    pub plane_y: f32,
    pub object_id: u16,
    pub faces: Vec<LayerFaceSpec>,
}
/// A moving object: a packed clip of per-frame cube-face cutouts (see `anim`), looped on the
/// simulation clock. The background must be baked without it.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct AnimationSpec {
    pub name: String,
    pub object_id: u16,
    /// Approximate world-Y distance, used for depth where a cutout pixel has none.
    pub plane_y: f32,
    /// The packed `.anim` clip, relative to the bundle.
    pub file: String,
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Manifest {
    pub version: u32,
    #[serde(default)]
    pub optics: crate::camera::Optics,
    #[serde(default = "default_origin")]
    pub camera_origin: [f32; 3],
    #[serde(default = "default_vehicle_enabled")]
    pub vehicle_enabled: bool,
    pub depth_convention: String,
    pub faces: Vec<FaceSpec>,
    #[serde(default)]
    pub layers: Vec<LayerSpec>,
    #[serde(default)]
    pub animations: Vec<AnimationSpec>,
}
fn default_vehicle_enabled() -> bool {
    true
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct FaceReport {
    pub name: String,
    pub size: u32,
}
#[derive(Clone, Debug, serde::Serialize)]
pub struct ValidationReport {
    pub version: u32,
    pub faces: Vec<FaceReport>,
    pub foreground_layers: usize,
    pub vehicle_enabled: bool,
    /// Per animation: name, frames, fps and packed size in bytes.
    pub animations: Vec<AnimationReport>,
}
#[derive(Clone, Debug, serde::Serialize)]
pub struct AnimationReport {
    pub name: String,
    pub frames: usize,
    pub fps: f32,
    pub packed_bytes: usize,
}
fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
/// Resolve an existing asset inside its bundle, rejecting traversal and escaping symlinks.
pub(crate) fn asset_path(dir: &Path, name: &str) -> Result<PathBuf> {
    let path = Path::new(name);
    ensure!(
        !name.is_empty() && path.components().all(|c| matches!(c, Component::Normal(_))),
        "Asset must use a relative path without traversal: {name}"
    );
    let root = dir.canonicalize().context("Resolve asset directory")?;
    let full = root
        .join(path)
        .canonicalize()
        .with_context(|| format!("Missing asset: {name}"))?;
    ensure!(
        full.starts_with(&root) && full.is_file(),
        "Asset escapes its bundle or is not a file: {name}"
    );
    Ok(full)
}
impl Manifest {
    pub fn read(dir: &Path) -> Result<Self> {
        let path = asset_path(dir, "scene.json")?;
        let spec: Self =
            serde_json::from_slice(&std::fs::read(path)?).context("Parse scene.json")?;
        spec.validate(dir)?;
        Ok(spec)
    }
    /// Validate metadata and file containment. `validate_assets` also decodes all payloads.
    pub fn validate(&self, dir: &Path) -> Result<()> {
        ensure!(
            (1..=2).contains(&self.version),
            "Unsupported scene version {}",
            self.version
        );
        ensure!(
            self.depth_convention == "cube_face_axial_metres",
            "Expected cube_face_axial_metres depth convention"
        );
        ensure!(
            self.camera_origin == default_origin(),
            "This format requires camera_origin [0,0,2.5]; translate your Blender scene to that optical centre"
        );
        self.optics.validate().context("Invalid scene optics")?;
        ensure!(self.faces.len() == 6, "Expected exactly six cube faces");
        ensure!(
            self.layers.len() <= 16,
            "At most 16 foreground layers are supported"
        );
        ensure!(
            self.version == 2 || self.layers.is_empty(),
            "Foreground layers require scene version 2"
        );
        let mut names = HashSet::new();
        let dot = |a: V, b: V| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        for f in &self.faces {
            ensure!(
                identifier(&f.name) && names.insert(&f.name),
                "Invalid or duplicate face name: {}",
                f.name
            );
            ensure!(
                f.forward.into_iter().chain(f.up).all(f32::is_finite)
                    && (dot(f.forward, f.forward) - 1.).abs() < 1e-5
                    && (dot(f.up, f.up) - 1.).abs() < 1e-5
                    && dot(f.forward, f.up).abs() < 1e-5,
                "Invalid orthonormal basis for {}",
                f.name
            );
            for suffix in [".png", "_depth.exr", "_ids.exr"] {
                asset_path(dir, &format!("{}{suffix}", f.name))?;
            }
        }
        for (i, a) in self.faces.iter().enumerate() {
            ensure!(
                self.faces
                    .iter()
                    .any(|b| dot(a.forward, b.forward) < -0.99999),
                "Cube direction {} has no opposite",
                a.name
            );
            for b in self.faces.iter().skip(i + 1) {
                let d = dot(a.forward, b.forward);
                ensure!(
                    d.abs() < 1e-5 || d < -0.99999,
                    "Cube directions must be distinct, opposite or perpendicular"
                );
            }
        }
        let mut layer_names = HashSet::new();
        let mut ids = HashSet::new();
        for l in &self.layers {
            ensure!(
                identifier(&l.name) && layer_names.insert(&l.name),
                "Invalid or duplicate layer name: {}",
                l.name
            );
            ensure!(
                l.plane_y.is_finite() && l.plane_y > 0.,
                "Invalid plane_y for {}",
                l.name
            );
            ensure!(
                l.object_id > 0 && ids.insert(l.object_id),
                "Layer IDs must be nonzero and unique"
            );
            ensure!(
                !self.vehicle_enabled || l.object_id != 100,
                "Layer ID 100 is reserved for the enabled vehicle"
            );
            ensure!(!l.faces.is_empty(), "Layer {} has no visible faces", l.name);
            let mut seen = HashSet::new();
            for f in &l.faces {
                ensure!(
                    names.contains(&f.name) && seen.insert(&f.name),
                    "Unknown or duplicate face {} in {}",
                    f.name,
                    l.name
                );
                let [x, y, w, h] = f.crop;
                ensure!(
                    (2..=16384).contains(&f.size)
                        && w > 0
                        && h > 0
                        && x <= f.size
                        && y <= f.size
                        && w <= f.size - x
                        && h <= f.size - y,
                    "Invalid crop in {} / {}",
                    l.name,
                    f.name
                );
                for name in [&f.rgba, &f.depth] {
                    let path = asset_path(dir, name)?;
                    ensure!(
                        std::fs::metadata(&path)?.len() == (w * h * 4) as u64,
                        "Invalid byte length for {name}; expected {}",
                        w * h * 4
                    );
                }
            }
        }
        ensure!(
            self.animations.len() <= 16,
            "At most 16 animations are supported"
        );
        for a in &self.animations {
            ensure!(
                identifier(&a.name) && layer_names.insert(&a.name),
                "Invalid or duplicate animation name: {}",
                a.name
            );
            ensure!(
                a.plane_y.is_finite() && a.plane_y > 0.,
                "Invalid plane_y for {}",
                a.name
            );
            ensure!(
                a.object_id > 0 && ids.insert(a.object_id),
                "Animation IDs must be nonzero and unique"
            );
            asset_path(dir, &a.file)?;
        }
        Ok(())
    }
}
