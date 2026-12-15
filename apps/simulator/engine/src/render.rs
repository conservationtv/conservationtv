use crate::Quality;
use crate::anim::Clip;
use crate::assets::{AnimationReport, FaceReport, Manifest, ValidationReport, asset_path};
use crate::camera::Camera;
use anyhow::{Context, Result, ensure};
use image::RgbImage;
use rayon::prelude::*;
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};

mod gpu;
pub use gpu::Renderer;

type V = [f32; 3];
fn dot(a: V, b: V) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: V, b: V) -> V {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
struct Face {
    name: String,
    f: V,
    u: V,
    r: V,
    color: RgbImage,
    mips: Vec<RgbImage>,
    depth: Vec<f32>,
    ids: Vec<u16>,
}
struct Cutout {
    face: usize,
    size: usize,
    crop: [usize; 4],
    rgba: Vec<u8>,
    depth: Vec<f32>,
}
struct Layer {
    plane_y: f32,
    id: u16,
    faces: Vec<Cutout>,
}
/// A moving object, still compressed; decoded a frame at a time as it plays.
struct Animation {
    name: String,
    plane_y: f32,
    id: u16,
    clip: Clip,
    max_pixels: usize,
}
pub struct Scene {
    quality: Quality,
    // Held until this camera closes. Bound the number of large Auto scenes per process.
    _detail: Option<DetailPermit>,
    manifest: Manifest,
    vehicle_enabled: bool,
    faces: Vec<Face>,
    layers: Vec<Layer>,
    animations: Vec<Animation>,
    linear: [f32; 256],
    srgb: Vec<u8>,
    /// When every face looks along an axis (as baked cubes do): the face for each axis's positive
    /// and negative direction, so a ray's face is its largest component's.
    axis_faces: Option<[[usize; 2]; 3]>,
    /// Draws moving frames when `use_renderer` found a GPU; until it fails.
    gpu: Option<gpu::GpuScene>,
    gpu_failed: AtomicBool,
}
/// Depth-of-field features. Performance applies these once settled. Enhanced
/// renderers use the same settings during camera movement and at rest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DepthOfField {
    /// Spread each pixel's blur over its neighbours, front over back, as a lens does, so an
    /// out-of-focus object loses its hard outline, whether it's nearer than the focus or further.
    /// What lies behind a pixel reaches it only as far as that pixel's own blur, so a sharp subject
    /// stays sharp in front of a blurred background.
    pub spread: bool,
    /// A denser disc of samples, at full resolution, so large blur is smooth.
    pub smooth: bool,
    /// Brighten near-white pixels inside the blur, so highlights open into bright discs.
    pub highlights: bool,
}
impl Default for DepthOfField {
    fn default() -> Self {
        Self::ALL
    }
}
impl DepthOfField {
    pub const ALL: Self = Self {
        spread: true,
        smooth: true,
        highlights: true,
    };
    /// The fast blur alone, as before these improvements.
    pub const ORIGINAL: Self = Self {
        spread: false,
        smooth: false,
        highlights: false,
    };
    fn any(self) -> bool {
        self.spread || self.smooth || self.highlights
    }
}

#[derive(Clone)]
pub struct Frame {
    pub rgb: Vec<u8>,
    pub depth: Vec<f32>,
    pub ids: Vec<u16>,
    pub af_distance: f32,
    pub render_ms: f64,
    /// The frame this one was drawn over (its address) and the rectangles that differ from it,
    /// so a consumer holding that frame's conversion (the encoder's YUV) can patch just those.
    pub(crate) since: Option<(usize, Vec<[usize; 4]>)>,
}
impl Frame {
    /// Upscale moving previews; keep depth/IDs discrete to preserve picking boundaries.
    pub(crate) fn resized(&self, sw: usize, sh: usize, w: usize, h: usize) -> Self {
        let rgb = if sw <= w && sh <= h {
            upscale(&self.rgb, sw, sh, w, h)
        } else {
            let image = RgbImage::from_raw(sw as u32, sh as u32, self.rgb.clone()).unwrap();
            image::imageops::resize(
                &image,
                w as u32,
                h as u32,
                image::imageops::FilterType::Triangle,
            )
            .into_raw()
        };
        let mut depth = vec![0.; w * h];
        let mut ids = vec![0; w * h];
        let columns: Vec<usize> = (0..w).map(|x| x * sw / w).collect();
        depth
            .par_chunks_mut(w)
            .zip(ids.par_chunks_mut(w))
            .enumerate()
            .for_each(|(y, (zs, is))| {
                let row = y * sh / h * sw;
                for ((z, id), &x) in zs.iter_mut().zip(is).zip(&columns) {
                    *z = self.depth[row + x];
                    *id = self.ids[row + x];
                }
            });
        Self {
            rgb,
            depth,
            ids,
            af_distance: self.af_distance,
            render_ms: self.render_ms,
            since: None,
        }
    }

    /// The frame as planar YUV 4:2:0 (I420), BT.601 limited range: what FFmpeg's own rgb24 to yuv420p
    /// conversion produced, so the encoder sees the same colours without converting every frame itself.
    /// Chroma averages each 2x2 block; frame dimensions are always even.
    /// Re-converts the rectangle `[x0, y0, x1, y1]` (widened to even bounds) into an existing
    /// I420 buffer of this frame's size.
    pub(crate) fn yuv420p_rect(
        &self,
        out: &mut [u8],
        w: usize,
        h: usize,
        [x0, y0, x1, y1]: [usize; 4],
    ) {
        let (x0, y0) = (x0 & !1, y0 & !1);
        let (x1, y1) = ((x1 + 1).min(w) & !1, (y1 + 1).min(h) & !1);
        let (cw, ch) = (w / 2, h / 2);
        let rgb = &self.rgb;
        let (luma, chroma) = out.split_at_mut(w * h);
        let (u_plane, v_plane) = chroma.split_at_mut(cw * ch);
        for y in y0..y1 {
            for x in x0..x1 {
                let i = (y * w + x) * 3;
                let (r, g, b) = (rgb[i] as i32, rgb[i + 1] as i32, rgb[i + 2] as i32);
                luma[y * w + x] = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16) as u8;
            }
        }
        for cy in y0 / 2..y1 / 2 {
            for cx in x0 / 2..x1 / 2 {
                let (mut r, mut g, mut b) = (0i32, 0i32, 0i32);
                for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                    let i = ((2 * cy + dy) * w + 2 * cx + dx) * 3;
                    r += rgb[i] as i32;
                    g += rgb[i + 1] as i32;
                    b += rgb[i + 2] as i32;
                }
                let (r, g, b) = ((r + 2) >> 2, (g + 2) >> 2, (b + 2) >> 2);
                u_plane[cy * cw + cx] = (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128) as u8;
                v_plane[cy * cw + cx] = (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128) as u8;
            }
        }
    }
    pub fn yuv420p(&self, w: usize, h: usize) -> Vec<u8> {
        i420(&self.rgb, w, h)
    }

    /// Averaged down to w×h (same shape); depth and IDs take the nearest sample, as `resized` does.
    pub(crate) fn downscaled(&self, sw: usize, sh: usize, w: usize, h: usize) -> Self {
        let rgb = crate::video::fit(&self.rgb, sw, sh, w, h);
        let mut depth = vec![0.; w * h];
        let mut ids = vec![0; w * h];
        depth
            .par_iter_mut()
            .zip(ids.par_iter_mut())
            .enumerate()
            .for_each(|(i, (z, id))| {
                let j = ((i / w * 2 + 1) * sh / (2 * h)) * sw + (i % w * 2 + 1) * sw / (2 * w);
                *z = self.depth[j];
                *id = self.ids[j];
            });
        Self {
            rgb,
            depth,
            ids,
            af_distance: self.af_distance,
            render_ms: self.render_ms,
            since: None,
        }
    }
}

/// RGB `sw`×`sh` enlarged to `w`×`h` bilinearly; see `enlarge`.
fn upscale(src: &[u8], sw: usize, sh: usize, w: usize, h: usize) -> Vec<u8> {
    let mut out = vec![0u8; w * h * 3];
    enlarge::<3>(src, sw, sh, &mut out, w, h);
    out
}

/// A moving camera's smaller RGB frame (`sw`×`sh`) as I420 at the output size: converted at its
/// own size, then each plane enlarged, which is half the bytes of enlarging the RGB.
pub(crate) fn enlarged_i420(rgb: &[u8], sw: usize, sh: usize, w: usize, h: usize) -> Vec<u8> {
    let small = i420(rgb, sw, sh);
    let (small_y, small_uv) = small.split_at(sw * sh);
    let (small_u, small_v) = small_uv.split_at((sw / 2) * (sh / 2));
    let mut out = vec![0u8; w * h + 2 * (w / 2) * (h / 2)];
    let (y, uv) = out.split_at_mut(w * h);
    let (u, v) = uv.split_at_mut((w / 2) * (h / 2));
    enlarge::<1>(small_y, sw, sh, y, w, h);
    enlarge::<1>(small_u, sw / 2, sh / 2, u, w / 2, h / 2);
    enlarge::<1>(small_v, sw / 2, sh / 2, v, w / 2, h / 2);
    out
}

/// `C`-channel pixels `sw`×`sh` enlarged into `out` (`w`×`h`) bilinearly, as a triangle filter
/// does when it enlarges (pixel centres aligned, edges clamped), in parallel and in 8-bit fixed
/// point.
fn enlarge<const C: usize>(src: &[u8], sw: usize, sh: usize, out: &mut [u8], w: usize, h: usize) {
    // Per output column or row: the two source indices either side and the far one's weight /256.
    let taps = |n: usize, sn: usize| -> Vec<(usize, usize, u32)> {
        (0..n)
            .map(|i| {
                let s = ((i as f32 + 0.5) * sn as f32 / n as f32 - 0.5).clamp(0., (sn - 1) as f32);
                let s0 = s as usize;
                (
                    s0,
                    (s0 + 1).min(sn - 1),
                    ((s - s0 as f32) * 256.).round() as u32,
                )
            })
            .collect()
    };
    let (columns, rows) = (taps(w, sw), taps(h, sh));
    out.par_chunks_mut(w * C).zip(&rows).for_each_init(
        || vec![0u32; sw * C],
        |blend, (row, &(y0, y1, fy))| {
            // The two source rows blended once (×256), then each output pixel across.
            let (r0, r1) = (
                &src[y0 * sw * C..(y0 + 1) * sw * C],
                &src[y1 * sw * C..(y1 + 1) * sw * C],
            );
            for ((b, &p0), &p1) in blend.iter_mut().zip(r0).zip(r1) {
                *b = p0 as u32 * (256 - fy) + p1 as u32 * fy;
            }
            let blend = blend.as_chunks::<C>().0;
            for (px, &(x0, x1, fx)) in row.as_chunks_mut::<C>().0.iter_mut().zip(&columns) {
                let (a, b) = (blend[x0], blend[x1]);
                for k in 0..C {
                    px[k] = ((a[k] * (256 - fx) + b[k] * fx + (1 << 15)) >> 16) as u8;
                }
            }
        },
    );
}

/// RGB (w×h) as planar YUV 4:2:0; see `Frame::yuv420p`.
pub(crate) fn i420(rgb: &[u8], w: usize, h: usize) -> Vec<u8> {
    let (cw, ch) = (w / 2, h / 2);
    let mut out = vec![0u8; w * h + 2 * cw * ch];
    let (luma, chroma) = out.split_at_mut(w * h);
    let (u_plane, v_plane) = chroma.split_at_mut(cw * ch);
    luma.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        for (x, out) in row.iter_mut().enumerate() {
            let i = (y * w + x) * 3;
            let (r, g, b) = (rgb[i] as i32, rgb[i + 1] as i32, rgb[i + 2] as i32);
            *out = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16) as u8;
        }
    });
    u_plane
        .par_chunks_mut(cw)
        .zip(v_plane.par_chunks_mut(cw))
        .enumerate()
        .for_each(|(cy, (u_row, v_row))| {
            for cx in 0..cw {
                let (mut r, mut g, mut b) = (0i32, 0i32, 0i32);
                for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                    let i = ((2 * cy + dy) * w + 2 * cx + dx) * 3;
                    r += rgb[i] as i32;
                    g += rgb[i + 1] as i32;
                    b += rgb[i + 2] as i32;
                }
                let (r, g, b) = ((r + 2) >> 2, (g + 2) >> 2, (b + 2) >> 2);
                u_row[cx] = (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128) as u8;
                v_row[cx] = (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128) as u8;
            }
        });
    out
}
#[derive(Clone, Copy)]
struct Pixel {
    rgba: [f32; 4],
    z: f32,
}
impl Pixel {
    fn empty(z: f32) -> Self {
        Self { rgba: [0.; 4], z }
    }
}
#[derive(Clone, Copy)]
struct Ray {
    d: V,
    inv: f32,
    face: usize,
    u: f32,
    v: f32,
    lod: f32,
}
struct Projected {
    pixels: Vec<Pixel>,
    plane_y: f32,
    id: u16,
    bounds: Option<[usize; 4]>,
}

type ViewKey = (usize, usize, bool, bool, [f32; 3], crate::camera::Optics);
/// A drawn frame with the focus and time it was drawn at, its depth of field, and whether its
/// blur was the moving camera's coarser one.
type CachedFrame = (f32, f64, Option<DepthOfField>, bool, Arc<Frame>);
// Owned by a render session, never shared between scenes or renderer threads.
#[derive(Default)]
pub(crate) struct RenderCache {
    /// The view `rays`, `background`, `layers`, `depth` and `ids` were projected for.
    key: Option<ViewKey>,
    /// The view `frame` shows, wherever it was drawn.
    view: Option<ViewKey>,
    rays: Vec<Ray>,
    background: Vec<Pixel>,
    layers: Vec<Projected>,
    depth: Vec<f32>,
    ids: Vec<u16>,
    af_distance: f32,
    // Shared, so a frame reused while nothing changes costs a pointer copy, not ~8 MB.
    frame: Option<CachedFrame>,
    pub(crate) quality: Option<Quality>,
    gpu_settings: Option<(Quality, DepthOfField)>,
    // Animations drawn over that static frame: each one's decoder and last drawn rectangles, and
    // the output with the base it was drawn on.
    animations: Vec<Playing>,
    out: Option<(Arc<Frame>, Arc<Frame>)>,
}
struct DetailPermit;
static DETAIL_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
impl Drop for DetailPermit {
    fn drop(&mut self) {
        DETAIL_COUNT.fetch_sub(1, Ordering::Relaxed);
    }
}

struct Playing {
    layer: Option<(usize, Layer)>,
    rects: Vec<[usize; 4]>,
}

impl Animation {
    fn decode(&self, f: usize) -> Result<Layer> {
        let cuts = self.clip.frame(f)?;
        let faces = cuts
            .into_iter()
            .map(|c| {
                let [x, y, cw, _] = c.crop.map(|v| v as usize);
                let depth = c
                    .depth
                    .iter()
                    .enumerate()
                    .map(|(i, &d)| {
                        if d == 0 {
                            f32::INFINITY
                        } else {
                            radial(
                                self.clip.depth(d),
                                (x + i % cw) as f32,
                                (y + i / cw) as f32,
                                c.size as f32,
                            )
                        }
                    })
                    .collect();
                Cutout {
                    face: c.face as usize,
                    size: c.size as usize,
                    crop: c.crop.map(|v| v as usize),
                    rgba: c.rgba,
                    depth,
                }
            })
            .collect();
        Ok(Layer {
            plane_y: self.plane_y,
            id: self.id,
            faces,
        })
    }

    fn index(&self, time: f64) -> usize {
        ((time * self.clip.fps as f64).floor() as i64).rem_euclid(self.clip.frames() as i64)
            as usize
    }
}

fn radial(z: f32, x: f32, y: f32, n: f32) -> f32 {
    let a = 2. * (x + 0.5) / n - 1.;
    let b = 2. * (y + 0.5) / n - 1.;
    z * (1. + a * a + b * b).sqrt()
}
impl Scene {
    pub fn load(dir: &Path) -> Result<Self> {
        Self::load_for(dir, Quality::Performance, Renderer::Cpu)
    }

    pub(crate) fn load_for(dir: &Path, quality: Quality, renderer: Renderer) -> Result<Self> {
        let detail = quality.initial() != Quality::Performance
            && renderer != Renderer::Cpu
            && quality != Quality::Balanced
            && dir.join("detail/py.png").is_file()
            && gpu::supports_detail();
        let permit = if detail
            && DETAIL_COUNT
                .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                    (quality != Quality::Auto || n < 2).then_some(n + 1)
                })
                .is_ok()
        {
            Some(DetailPermit)
        } else {
            None
        };
        if let Some(permit) = permit {
            match Self::load_source(dir, quality, Some(permit)) {
                Ok(scene) => return Ok(scene),
                Err(error) => {
                    eprintln!("Cannot use detailed assets, loading the standard scene: {error:#}")
                }
            }
        }
        Self::load_source(dir, quality, None)
    }

    pub(crate) fn validate_detail(dir: &Path) -> Result<()> {
        if dir.join("detail/py.png").exists() {
            DETAIL_COUNT.fetch_add(1, Ordering::Relaxed);
            Self::load_source(dir, Quality::High, Some(DetailPermit))?;
        }
        Ok(())
    }

    fn load_source(dir: &Path, quality: Quality, permit: Option<DetailPermit>) -> Result<Self> {
        let spec = Manifest::read(dir)?;
        let manifest = spec.clone();
        ensure!(
            (1..=2).contains(&spec.version) && spec.depth_convention == "cube_face_axial_metres",
            "Expected v1/v2 cube_face_axial_metres scene"
        );
        ensure!(spec.faces.len() == 6, "Expected six cube faces");
        ensure!(
            spec.layers.len() <= 16,
            "At most 16 foreground layers are supported"
        );
        let mut faces = Vec::new();
        for s in spec.faces {
            let prefix = if permit.is_some() && s.name == "py" {
                "detail/"
            } else {
                ""
            };
            let color = image::open(asset_path(dir, &format!("{prefix}{}.png", s.name))?)
                .context("Load cube color")?
                .to_rgb8();
            let depth = image::open(asset_path(dir, &format!("{prefix}{}_depth.exr", s.name))?)?
                .to_rgb32f();
            let ids =
                image::open(asset_path(dir, &format!("{prefix}{}_ids.exr", s.name))?)?.to_rgb32f();
            ensure!(
                (2..=16384).contains(&color.width())
                    && color.width() == color.height()
                    && color.dimensions() == depth.dimensions()
                    && color.dimensions() == ids.dimensions(),
                "Cube faces must have matching square dimensions"
            );
            ensure!(
                (dot(s.forward, s.forward) - 1.).abs() < 1e-5
                    && (dot(s.up, s.up) - 1.).abs() < 1e-5
                    && dot(s.forward, s.up).abs() < 1e-5,
                "Invalid face basis"
            );
            ensure!(
                depth.pixels().all(|p| !p[0].is_nan() && p[0] > 0.),
                "Depth must be positive (infinity is allowed for sky): {}",
                s.name
            );
            ensure!(
                ids.pixels().all(|p| p[0].is_finite()
                    && p[0] >= 0.
                    && p[0] <= 65535.
                    && p[0].fract() == 0.),
                "IDs must be integral u16 values: {}",
                s.name
            );
            faces.push(Face {
                name: s.name,
                f: s.forward,
                u: s.up,
                r: cross(s.forward, s.up),
                mips: color_mips(&color),
                color,
                depth: depth
                    .enumerate_pixels()
                    .map(|(x, y, p)| radial(p[0], x as f32, y as f32, depth.width() as f32))
                    .collect(),
                ids: ids.pixels().map(|p| p[0] as u16).collect(),
            });
        }
        for a in 0..6 {
            for b in a + 1..6 {
                ensure!(
                    dot(faces[a].f, faces[b].f) < 0.01,
                    "Duplicated cube direction"
                );
            }
        }
        let mut layers = Vec::new();
        for layer in spec.layers {
            ensure!(
                layer.plane_y.is_finite() && layer.plane_y > 0.,
                "Invalid plane_y for {}",
                layer.name
            );
            let mut cuts = Vec::new();
            for c in layer.faces {
                let face = faces
                    .iter()
                    .position(|f| f.name == c.name)
                    .context("Unknown layer face")?;
                let [x, y, w, h] = c.crop;
                ensure!(
                    c.size > 1
                        && c.size <= 16384
                        && w > 0
                        && h > 0
                        && x <= c.size
                        && y <= c.size
                        && w <= c.size - x
                        && h <= c.size - y,
                    "Invalid crop"
                );
                let rgba = std::fs::read(asset_path(dir, &c.rgba)?)?;
                let bytes = std::fs::read(asset_path(dir, &c.depth)?)?;
                ensure!(
                    rgba.len() == w * h * 4 && bytes.len() == w * h * 4,
                    "Invalid cropped layer data length"
                );
                ensure!(
                    c.size == faces[face].color.width() as usize,
                    "Layer size must match its background cube face: {}",
                    c.name
                );
                for (i, b) in bytes.as_chunks::<4>().0.iter().enumerate() {
                    let z = f32::from_le_bytes(*b);
                    ensure!(
                        rgba[i * 4 + 3] == 0 || (!z.is_nan() && z > 0.),
                        "Invalid visible layer depth: {} pixel {}",
                        c.name,
                        i
                    );
                }
                let depth = bytes
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .enumerate()
                    .map(|(i, b)| {
                        radial(
                            f32::from_le_bytes(*b),
                            (x + i % w) as f32,
                            (y + i / w) as f32,
                            c.size as f32,
                        )
                    })
                    .collect();
                cuts.push(Cutout {
                    face,
                    size: c.size,
                    crop: c.crop,
                    rgba,
                    depth,
                });
            }
            layers.push(Layer {
                plane_y: layer.plane_y,
                id: layer.object_id,
                faces: cuts,
            });
        }
        let mut animations = Vec::new();
        for spec in &manifest.animations {
            let file = if permit.is_some() {
                format!("detail/{}", spec.file)
            } else {
                spec.file.clone()
            };
            let bytes = std::fs::read(asset_path(dir, &file)?)
                .with_context(|| format!("Read {}", spec.file))?;
            let clip = Clip::parse(bytes, faces.len())
                .with_context(|| format!("Animation {}", spec.name))?;
            // Decode every frame once: a corrupt clip fails here, not mid-stream.
            let mut max_pixels = 0;
            for frame in 0..clip.frames() {
                let mut pixels = 0;
                for cut in clip
                    .frame(frame)
                    .with_context(|| format!("Animation {} frame {frame}", spec.name))?
                {
                    pixels += cut.depth.len();
                    max_pixels = max_pixels.max(pixels);
                    let n = faces[cut.face as usize].color.width();
                    ensure!(
                        cut.size == n,
                        "Animation {} frame {frame}: cutout size {} doesn't match face {}",
                        spec.name,
                        cut.size,
                        faces[cut.face as usize].name
                    );
                    ensure!(
                        cut.rgba
                            .as_chunks::<4>()
                            .0
                            .iter()
                            .zip(&cut.depth)
                            .all(|(p, &d)| p[3] == 0 || d > 0),
                        "Animation {} frame {frame}: visible pixels need depth",
                        spec.name
                    );
                }
            }
            animations.push(Animation {
                name: spec.name.clone(),
                plane_y: spec.plane_y,
                id: spec.object_id,
                clip,
                max_pixels,
            });
        }
        let linear = std::array::from_fn(|i| {
            let s = i as f32 / 255.;
            if s <= 0.04045 {
                s / 12.92
            } else {
                ((s + 0.055) / 1.055).powf(2.4)
            }
        });
        let srgb = (0..=65535)
            .map(|i| {
                let l = i as f32 / 65535.;
                let s = if l <= 0.0031308 {
                    l * 12.92
                } else {
                    1.055 * l.powf(1. / 2.4) - 0.055
                };
                (s * 255.).round() as u8
            })
            .collect();
        Ok(Self {
            manifest,
            quality: quality.initial(),
            _detail: permit,
            vehicle_enabled: spec.vehicle_enabled,
            layers,
            animations,
            linear,
            srgb,
            axis_faces: axis_faces(&faces),
            faces,
            gpu: None,
            gpu_failed: AtomicBool::new(false),
        })
    }
    pub(crate) fn configure_quality(&mut self, quality: Quality) {
        self.quality = quality.initial();
    }

    pub(crate) fn quality(&self) -> Quality {
        if self.gpu.is_none() || self.gpu_failed.load(Ordering::Relaxed) {
            Quality::Performance
        } else {
            self.quality
        }
    }

    pub(crate) fn static_view(&self) -> bool {
        !self.vehicle_enabled && self.animations.is_empty()
    }

    pub(crate) fn detail_width(&self) -> u32 {
        self.faces
            .iter()
            .find(|f| f.name == "py")
            .map_or(0, |f| f.color.width())
    }

    /// Chooses what draws moving frames, and says what that is. `Auto` times a few moving
    /// `w`×`h` frames on the GPU and on the CPU (the caller's rayon pool) and keeps the GPU if it's
    /// about as fast or faster, which leaves the CPU free to encode and serve.
    /// `Gpu` takes the GPU whatever its speed, and fails without one.
    pub fn use_renderer(
        &mut self,
        renderer: Renderer,
        w: usize,
        h: usize,
        focus: bool,
        aa: bool,
    ) -> Result<String> {
        self.gpu = None;
        self.gpu_failed.store(false, Ordering::Relaxed);
        if renderer == Renderer::Cpu {
            return Ok("CPU".into());
        }
        // The mean of four moving frames, after two to warm up, drawn as a camera draws them
        // (one cache throughout, so the GPU's frames overlap as they do in a running camera).
        let time = |scene: &Scene| {
            let mut cam = Camera::new(crate::CameraModel::default(), scene.manifest.optics);
            cam.velocity[0] = 20.;
            let mut cache = RenderCache::default();
            let times: Vec<f64> = (0..6)
                .map(|_| {
                    cam.tick(1. / 30.);
                    let start = Instant::now();
                    let _ = scene.render_cached(&cam, w, h, focus, aa, None, &mut cache);
                    start.elapsed().as_secs_f64() * 1000.
                })
                .skip(2)
                .collect();
            times.iter().sum::<f64>() / times.len() as f64
        };
        // Keep mixed foreground/animation stacks on the original compositor.
        if !self.animations.is_empty()
            && (!self.layers.is_empty() || self.vehicle_enabled || self.animations.len() > 2)
        {
            self.quality = Quality::Performance;
        }
        let g = match gpu::GpuScene::new(self) {
            Ok(g) => g,
            Err(e) if renderer == Renderer::Auto => return Ok(format!("CPU (no GPU: {e:#})")),
            Err(e) => return Err(e.context("The GPU renderer")),
        };
        let cpu_ms = (renderer == Renderer::Auto).then(|| time(self));
        let name = g.name().to_string();
        self.gpu = Some(g);
        let Some(cpu_ms) = cpu_ms else {
            return Ok(format!("GPU: {name}"));
        };
        let gpu_ms = time(self);
        if self.gpu_failed.load(Ordering::Relaxed) {
            self.gpu = None;
            return Ok(format!("CPU (the GPU, {name}, failed)"));
        }
        let timings = format!(
            "{w}x{h} moving frames took {gpu_ms:.1} ms on the GPU, {cpu_ms:.1} ms on the CPU"
        );
        // Near enough is the GPU's: it leaves the CPU to encode and serve.
        if gpu_ms <= cpu_ms * 1.2 {
            Ok(format!("GPU: {name} ({timings})"))
        } else {
            self.gpu = None;
            Ok(format!("CPU ({timings} on {name})"))
        }
    }
    /// What draws moving frames now: the GPU until it fails, else the CPU.
    pub fn renderer(&self) -> String {
        match &self.gpu {
            Some(g) if !self.gpu_failed.load(Ordering::Relaxed) => format!("GPU: {}", g.name()),
            _ => "CPU".into(),
        }
    }
    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }
    pub fn validation_report(&self) -> ValidationReport {
        ValidationReport {
            version: self.manifest.version,
            faces: self
                .faces
                .iter()
                .map(|f| FaceReport {
                    name: f.name.clone(),
                    size: f.color.width(),
                })
                .collect(),
            foreground_layers: self.layers.len(),
            vehicle_enabled: self.vehicle_enabled,
            animations: self
                .animations
                .iter()
                .map(|a| AnimationReport {
                    name: a.name.clone(),
                    frames: a.clip.frames(),
                    fps: a.clip.fps,
                    packed_bytes: a.clip.compressed_bytes(),
                })
                .collect(),
        }
    }
    fn ray(&self, d: V, inv: f32, footprint: f32) -> Ray {
        let (face, den) = match self.axis_faces {
            Some(axes) => {
                let k = if d[0].abs() >= d[1].abs() && d[0].abs() >= d[2].abs() {
                    0
                } else if d[1].abs() >= d[2].abs() {
                    1
                } else {
                    2
                };
                (axes[k][usize::from(d[k] < 0.)], d[k].abs())
            }
            None => {
                let (mut face, mut den) = (0, dot(self.faces[0].f, d));
                for i in 1..6 {
                    let candidate = dot(self.faces[i].f, d);
                    if candidate >= den {
                        face = i;
                        den = candidate;
                    }
                }
                (face, den)
            }
        };
        let f = &self.faces[face];
        let footprint = f.color.width() as f32 * footprint / (den * den);
        Ray {
            lod: if footprint > 1. {
                fast_log2(footprint)
            } else {
                0.
            },
            d,
            inv,
            face,
            u: (dot(f.r, d) / den + 1.) * 0.5,
            v: (1. - dot(f.u, d) / den) * 0.5,
        }
    }
    fn background(&self, ray: Ray) -> Pixel {
        let f = &self.faces[ray.face];
        let n = f.color.width() as usize;
        let x = (ray.u * n as f32 - 0.5).clamp(0., (n - 1) as f32);
        let y = (ray.v * n as f32 - 0.5).clamp(0., (n - 1) as f32);
        let index = y.round() as usize * n + x.round() as usize;
        let z = f.depth[index] * ray.inv;
        // Prefilter only color; retain full-resolution depth and IDs for occlusion and AF.
        let level = ray.lod.min(f.mips.len() as f32);
        let lo = level.floor() as usize;
        let hi = (lo + 1).min(f.mips.len());
        let tex = |l: usize| if l == 0 { &f.color } else { &f.mips[l - 1] };
        let mut rgba = self.sample_color(tex(lo), ray.u, ray.v);
        if hi != lo && level.fract() > 0.001 {
            let other = self.sample_color(tex(hi), ray.u, ray.v);
            for k in 0..3 {
                rgba[k] += (other[k] - rgba[k]) * level.fract();
            }
        }
        if !z.is_finite() || z > 1e6 {
            Pixel { rgba, z: 1e8 }
        } else {
            Pixel { rgba, z }
        }
    }
    /// The scene's object ID where `ray` meets the cube.
    fn face_id(&self, ray: Ray) -> u16 {
        let face = &self.faces[ray.face];
        let n = face.color.width() as usize;
        let x = (ray.u * n as f32).clamp(0., (n - 1) as f32) as usize;
        let y = (ray.v * n as f32).clamp(0., (n - 1) as f32) as usize;
        face.ids[y * n + x]
    }
    fn sample_color(&self, image: &RgbImage, u: f32, v: f32) -> [f32; 4] {
        let n = image.width() as usize;
        let x = (u * n as f32 - 0.5).clamp(0., (n - 1) as f32);
        let y = (v * n as f32 - 0.5).clamp(0., (n - 1) as f32);
        let (x0, y0) = (x as usize, y as usize);
        let (tx, ty) = (x - x0 as f32, y - y0 as f32);
        let (x1, y1) = ((x0 + 1).min(n - 1), (y0 + 1).min(n - 1));
        let raw: &[u8] = image.as_raw();
        let mut out = [0., 0., 0., 1.];
        for (i, w) in [
            (y0 * n + x0, (1. - tx) * (1. - ty)),
            (y0 * n + x1, tx * (1. - ty)),
            (y1 * n + x0, (1. - tx) * ty),
            (y1 * n + x1, tx * ty),
        ] {
            let p: &[u8; 3] = raw[i * 3..i * 3 + 3].try_into().unwrap();
            for k in 0..3 {
                out[k] += self.linear[p[k] as usize] * w;
            }
        }
        out
    }
    fn cutout(&self, layer: &Layer, ray: Ray) -> Pixel {
        let plane_z = plane_depth(layer.plane_y, ray);
        let mut pixel = Pixel::empty(plane_z);
        if let Some(c) = layer.faces.iter().find(|c| c.face == ray.face) {
            let [ox, oy, w, h] = c.crop;
            let x = ray.u * c.size as f32 - 0.5 - ox as f32;
            let y = ray.v * c.size as f32 - 0.5 - oy as f32;
            if x < 0. || y < 0. || x >= (w - 1) as f32 || y >= (h - 1) as f32 {
                return pixel;
            }
            let x0 = x as usize;
            let y0 = y as usize;
            let tx = x - x0 as f32;
            let ty = y - y0 as f32;
            let mut zs = 0.;
            for (i, weight) in [
                (y0 * w + x0, (1. - tx) * (1. - ty)),
                (y0 * w + x0 + 1, tx * (1. - ty)),
                ((y0 + 1) * w + x0, (1. - tx) * ty),
                ((y0 + 1) * w + x0 + 1, tx * ty),
            ] {
                let a = c.rgba[i * 4 + 3] as f32 / 255. * weight;
                // Premultiply before interpolation, including antialiased transparent edges.
                for k in 0..3 {
                    pixel.rgba[k] += self.linear[c.rgba[i * 4 + k] as usize] * a;
                }
                pixel.rgba[3] += a;
                let z = c.depth[i] * ray.inv;
                zs += if z.is_finite() && z < 1e6 {
                    z * a
                } else {
                    plane_z * a
                };
            }
            if pixel.rgba[3] > 0.001 {
                pixel.z = zs / pixel.rgba[3];
            }
        }
        pixel
    }
    fn vehicle(&self, ray: Ray, time: f32) -> Pixel {
        let z = plane_depth(14., ray);
        let mut p = Pixel::empty(z);
        if ray.d[1] <= 0.0001 {
            return p;
        }
        let t = 14. / ray.d[1];
        let wx = ray.d[0] * t - 16. * (time * 0.22).sin();
        let wz = 2.5 + ray.d[2] * t;
        let body = wx.abs() < 2. && (0.55..1.5).contains(&wz);
        let cab = (-0.8..1.5).contains(&wx) && (1.5..2.25).contains(&wz);
        let wheel = (wx - 1.3).powi(2) + (wz - 0.5).powi(2) < 0.20
            || (wx + 1.3).powi(2) + (wz - 0.5).powi(2) < 0.20;
        if body || cab || wheel {
            let c = if wheel {
                [24, 30, 36]
            } else if cab && wz > 1.65 && wx.abs() < 1.2 {
                [75, 130, 150]
            } else {
                [235, 114, 39]
            };
            p.rgba = [self.linear[c[0]], self.linear[c[1]], self.linear[c[2]], 1.];
        }
        p
    }
    /// A frame with the fast depth of field, as a moving camera gets.
    pub fn render(&self, cam: &Camera, w: usize, h: usize, focus: bool, aa: bool) -> Frame {
        self.render_with(cam, w, h, focus, aa, None)
    }
    /// A frame with `dof`'s depth-of-field improvements, as a settled camera gets; `None` (or
    /// `DepthOfField::ORIGINAL`) is the fast blur.
    pub fn render_with(
        &self,
        cam: &Camera,
        w: usize,
        h: usize,
        focus: bool,
        aa: bool,
        dof: Option<DepthOfField>,
    ) -> Frame {
        let frame = self.render_cached(cam, w, h, focus, aa, dof, &mut RenderCache::default());
        Arc::unwrap_or_clone(frame)
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_cached(
        &self,
        cam: &Camera,
        w: usize,
        h: usize,
        focus: bool,
        aa: bool,
        dof: Option<DepthOfField>,
        cache: &mut RenderCache,
    ) -> Arc<Frame> {
        if self.quality() != Quality::Performance {
            let quality = cache.quality.unwrap_or(self.quality);
            let settings = dof.unwrap_or_default();
            if cache.gpu_settings != Some((quality, settings)) {
                cache.view = None;
                cache.gpu_settings = Some((quality, settings));
            }
            let frame = self.render_base(cam, w, h, focus, aa, None, cache);
            if self.quality() != Quality::Performance || self.animations.is_empty() {
                return frame;
            }
            return self.overlay(cam, w, h, focus, frame, cache);
        }
        let base = self.render_base(cam, w, h, focus, aa, dof, cache);
        if self.animations.is_empty() {
            return base;
        }
        self.overlay(cam, w, h, focus, base, cache)
    }
    /// Whether the scene changes with time alone (its vehicle), so a settled frame would go stale.
    pub(crate) fn changes_with_time(&self) -> bool {
        self.vehicle_enabled
    }
    /// A settled camera's scene, without its animations, rendered with `dof` into a cache of its
    /// own: for a render made away from the camera's thread, handed over with `adopt_settled`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_settled(
        &self,
        cam: &Camera,
        w: usize,
        h: usize,
        focus: bool,
        aa: bool,
        dof: DepthOfField,
        cache: &mut RenderCache,
    ) -> Arc<Frame> {
        self.render_base(cam, w, h, focus, aa, Some(dof), cache)
    }
    /// Gives `cache` a settled scene `render_settled` made for `cam`, if `cache` holds that same
    /// view: `render_cached` with `dof` then draws the animations on it rather than rendering it
    /// again. Whether it was taken.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn adopt_settled(
        &self,
        cam: &Camera,
        w: usize,
        h: usize,
        focus: bool,
        aa: bool,
        dof: DepthOfField,
        base: Arc<Frame>,
        cache: &mut RenderCache,
    ) -> bool {
        let key = (
            w,
            h,
            focus,
            aa,
            [cam.actual.pan, cam.actual.tilt, cam.actual.zoom],
            cam.actual.optics,
        );
        if cache.view != Some(key) || self.vehicle_enabled {
            return false;
        }
        let dof = Some(dof).filter(|d| focus && d.any());
        cache.frame = Some((cam.actual.focus, cam.time, dof, false, base));
        true
    }
    /// The scene without its animations: cached while pose, focus and size hold still.
    #[allow(clippy::too_many_arguments)]
    fn render_base(
        &self,
        cam: &Camera,
        w: usize,
        h: usize,
        focus: bool,
        aa: bool,
        dof: Option<DepthOfField>,
        cache: &mut RenderCache,
    ) -> Arc<Frame> {
        // Only an improvement changes the picture: the original is the fast blur exactly.
        let dof = dof.filter(|d| focus && d.any());
        let start = Instant::now();
        let key = (
            w,
            h,
            focus,
            aa,
            [cam.actual.pan, cam.actual.tilt, cam.actual.zoom],
            cam.actual.optics,
        );
        // A moving camera's fast blur is evaluated on a coarser grid; the picture moves too fast to
        // see the difference, and it's the costliest part of a moving frame.
        let coarse = dof.is_none() && cam.is_moving();
        if cache.view == Some(key)
            && let Some((focal, time, cached_dof, was_coarse, frame)) = &cache.frame
            && *focal == cam.actual.focus
            && *cached_dof == dof
            && (!*was_coarse || coarse)
            && (*time == cam.time
                || (!self.vehicle_enabled
                    && (self.quality() == Quality::Performance
                        || self
                            .animations
                            .iter()
                            .all(|a| a.index(*time) == a.index(cam.time)))))
        {
            return frame.clone();
        }
        if dof.is_none()
            && let Some(g) = &self.gpu
            && !self.gpu_failed.load(Ordering::Relaxed)
        {
            // The GPU runs a frame behind while the camera moves: a frame of an earlier view (or,
            // as it starts, the last frame there was) goes out uncached, so the next call fetches
            // this view's own once the camera stops.
            let settings = cache
                .gpu_settings
                .unwrap_or((Quality::Performance, DepthOfField::ORIGINAL));
            let mut rendered = g.render(self, cam, w, h, focus, aa, coarse, settings);
            if let Ok(gpu::Rendered::Submitted) = rendered {
                if let Some((.., last)) = &cache.frame
                    && last.rgb.len() == w * h * 3
                {
                    let last = last.clone();
                    cache.view = None;
                    return last;
                }
                rendered = g.render(self, cam, w, h, focus, aa, coarse, settings);
            }
            match rendered {
                Ok(gpu::Rendered::Frame(frame, exact)) => {
                    let frame = Arc::new(frame);
                    if !exact {
                        cache.view = None;
                        cache.frame = Some((
                            cam.actual.focus,
                            cam.time,
                            dof,
                            coarse && focus && w >= 640,
                            frame.clone(),
                        ));
                        return frame;
                    }
                    cache.view = Some(key);
                    cache.frame = Some((
                        cam.actual.focus,
                        cam.time,
                        dof,
                        coarse && focus && w >= 640,
                        frame.clone(),
                    ));
                    return frame;
                }
                Ok(gpu::Rendered::Submitted) => {
                    unreachable!("a second call for the same view returns its frame")
                }
                Err(e) => {
                    eprintln!("The GPU renderer failed; the CPU draws from now on: {e:#}");
                    self.gpu_failed.store(true, Ordering::Relaxed);
                }
            }
        }
        let (sp, cp) = cam.actual.pan.to_radians().sin_cos();
        let (st, ct) = cam.actual.tilt.to_radians().sin_cos();
        let f = [sp * ct, cp * ct, st];
        let r = [cp, -sp, 0.];
        let u = cross(r, f);
        let tan = (cam.actual.fov().to_radians() * 0.5).tan();
        let max_radius = (12. * w as f32 / 640.).min(48.);
        let pad = if focus {
            max_radius.ceil() as usize + 2
        } else {
            0
        };
        let sw = w + 2 * pad;
        let sh = h + 2 * pad;
        if cache.key != Some(key) || self.vehicle_enabled {
            // The view's horizontal and vertical offsets per column and per row.
            let columns: Vec<f32> = (0..sw)
                .map(|x| (2. * (x as f32 - pad as f32 + 0.5) / w as f32 - 1.) * tan)
                .collect();
            let rows: Vec<f32> = (0..sh)
                .map(|y| {
                    (1. - 2. * (y as f32 - pad as f32 + 0.5) / h as f32) * tan * h as f32 / w as f32
                })
                .collect();
            let footprint = if aa { tan / w as f32 } else { 0. };
            let ray_at = |i: usize| {
                let (a, b) = (columns[i % sw], rows[i / sw]);
                let inv = 1. / (1. + a * a + b * b).sqrt();
                self.ray(
                    std::array::from_fn(|k| (f[k] + a * r[k] + b * u[k]) * inv),
                    inv,
                    footprint,
                )
            };
            let rays: Vec<Ray> = (0..sw * sh).into_par_iter().map(ray_at).collect();
            let background: Vec<Pixel> = rays.par_iter().map(|&ray| self.background(ray)).collect();
            let mut layers: Vec<Projected> = (0..self.layers.len()
                + usize::from(self.vehicle_enabled))
                .map(|n| {
                    let (plane_y, id) =
                        self.layers.get(n).map_or((14., 100), |l| (l.plane_y, l.id));
                    let pixels: Vec<Pixel> = rays
                        .par_iter()
                        .zip(&background)
                        .map(|(&ray, bg)| {
                            let mut p = if let Some(layer) = self.layers.get(n) {
                                self.cutout(layer, ray)
                            } else {
                                self.vehicle(ray, cam.time as f32)
                            };
                            // Retain complete hidden layers behind other cutouts, but respect opaque environment geometry.
                            if p.z > bg.z + 0.01 {
                                p.rgba = [0.; 4];
                            }
                            p
                        })
                        .collect();
                    let bounds = alpha_bounds(&pixels, sw);
                    Projected {
                        pixels,
                        plane_y,
                        id,
                        bounds,
                    }
                })
                .collect();
            // The authored foreground layers are parallel world-Y planes. Their order is stable wherever visible.
            layers.sort_by(|a, b| b.plane_y.total_cmp(&a.plane_y));
            let mut depth = vec![0.; w * h];
            let mut ids = vec![0; w * h];
            depth
                .par_iter_mut()
                .zip(ids.par_iter_mut())
                .enumerate()
                .for_each(|(i, (z, id))| {
                    let j = (i / w + pad) * sw + i % w + pad;
                    *z = background[j].z;
                    *id = self.face_id(rays[j]);
                    for layer in &layers {
                        let p = layer.pixels[j];
                        if p.rgba[3] > 0.5 && p.z < *z {
                            *z = p.z;
                            *id = layer.id;
                        }
                    }
                });
            let mut af = Vec::new();
            for y in h * 9 / 20..h * 11 / 20 {
                for x in w * 9 / 20..w * 11 / 20 {
                    let z = depth[y * w + x];
                    if z > 0. && z < 1000. {
                        af.push(z);
                    }
                }
            }
            let af_distance = if af.is_empty() {
                1000.
            } else {
                let middle = af.len() / 2;
                *af.select_nth_unstable_by(middle, f32::total_cmp).1
            };
            cache.rays = rays;
            cache.background = background;
            cache.layers = layers;
            cache.depth = depth;
            cache.ids = ids;
            cache.af_distance = af_distance;
            cache.key = Some(key);
        }
        let rays = &cache.rays;
        let background = &cache.background;
        let layers = &cache.layers;
        let af_distance = cache.af_distance;
        let focal = cam.actual.focus_distance();
        let scale = cam.actual.optics.defocus_scale
            * (cam.actual.optics.wide_fov_degrees / cam.actual.fov())
            * w as f32
            / 640.;
        let filter = Filter {
            w: sw,
            h: sh,
            inv_focal: 1. / focal,
            scale,
            max_radius,
            tiers: if dof.is_some_and(|d| d.smooth) {
                smooth_tiers()
            } else {
                original_tiers()
            },
            boost: dof.is_some_and(|d| d.highlights),
            nearest: dof.is_some_and(|d| d.smooth),
        };
        let rgb = if let Some(d) = dof {
            self.defocus_fine(&filter, background, layers, rays, w, h, pad, d.spread)
        } else {
            // Evaluate expensive defocus on a half-spaced grid for medium and larger views, and a
            // quarter-spaced one while the camera moves at 640 wide or more. Sharp color, depth and
            // object IDs remain full resolution. Background reconstruction rejects neighbors across
            // depth edges.
            let half_blur = focus && w >= 320;
            let step = if coarse && w >= 640 { 4 } else { 2 };
            let cw = sw.div_ceil(step);
            let ch = sh.div_ceil(step);
            let bg_blur: Vec<[f32; 4]> = if half_blur {
                (0..cw * ch)
                    .into_par_iter()
                    .map(|i| filter.background(background, (i % cw) * step, (i / cw) * step))
                    .collect()
            } else {
                Vec::new()
            };
            let layer_blur: Vec<Vec<[f32; 4]>> = if half_blur {
                layers
                    .iter()
                    .map(|layer| {
                        (0..cw * ch)
                            .into_par_iter()
                            .map(|i| {
                                let (x, y) = ((i % cw) * step, (i / cw) * step);
                                if !inside_expanded(layer.bounds, x, y, pad) {
                                    return [0.; 4];
                                }
                                filter.foreground(
                                    &layer.pixels,
                                    x,
                                    y,
                                    plane_depth(layer.plane_y, rays[y * sw + x]),
                                )
                            })
                            .collect()
                    })
                    .collect()
            } else {
                Vec::new()
            };
            let mut rgb = vec![0; w * h * 3];
            rgb.par_chunks_mut(3).enumerate().for_each(|(i, out)| {
                let x = i % w + pad;
                let y = i / w + pad;
                let j = y * sw + x;
                let mut c = if half_blur && filter.radius(background[j].z) >= 0.75 {
                    upsample_blur(&bg_blur, cw, ch, step, x, y, |sx, sy| {
                        compatible(background[j].z, background[sy * step * sw + sx * step].z)
                    })
                    // Moving, a pixel at a depth edge no grid point shares stays sharp rather than
                    // costing a blur of its own.
                    .unwrap_or_else(|| filter.background(background, x, y))
                } else if half_blur {
                    background[j].rgba
                } else if focus {
                    filter.background(background, x, y)
                } else {
                    background[j].rgba
                };
                for (li, layer) in layers.iter().enumerate() {
                    if !inside_expanded(layer.bounds, x, y, if focus { pad } else { 0 }) {
                        continue;
                    }
                    let center = layer.pixels[j];
                    let layer_z = if center.rgba[3] > 0.99 {
                        center.z
                    } else {
                        plane_depth(layer.plane_y, rays[j])
                    };
                    let a = if half_blur && filter.radius(layer_z) >= 0.75 {
                        upsample_blur(&layer_blur[li], cw, ch, step, x, y, |_, _| true)
                            .unwrap_or(center.rgba)
                    } else if half_blur {
                        center.rgba
                    } else if focus {
                        filter.foreground(&layer.pixels, x, y, plane_depth(layer.plane_y, rays[j]))
                    } else {
                        layer.pixels[j].rgba
                    };
                    for k in 0..3 {
                        c[k] = a[k] + c[k] * (1. - a[3]);
                    }
                }
                for k in 0..3 {
                    out[k] = self.srgb[(c[k].clamp(0., 1.) * 65535.).round() as usize];
                }
            });
            rgb
        };
        let frame = Frame {
            rgb,
            depth: cache.depth.clone(),
            ids: cache.ids.clone(),
            af_distance,
            render_ms: start.elapsed().as_secs_f64() * 1000.,
            since: None,
        };
        let frame = Arc::new(frame);
        cache.view = Some(key);
        cache.frame = Some((
            cam.actual.focus,
            cam.time,
            dof,
            coarse && focus && w >= 640,
            frame.clone(),
        ));
        frame
    }

    /// A settled camera's colour: every pixel blurred at full resolution, spread (`spread`) or
    /// gathered with `filter`'s discs and highlights, then the foreground layers over it.
    #[allow(clippy::too_many_arguments)]
    fn defocus_fine(
        &self,
        filter: &Filter,
        background: &[Pixel],
        layers: &[Projected],
        rays: &[Ray],
        w: usize,
        h: usize,
        pad: usize,
        spread: bool,
    ) -> Vec<u8> {
        let spread = spread.then(|| Spread::new(filter, background));
        let mut rgb = vec![0; w * h * 3];
        rgb.par_chunks_mut(3).enumerate().for_each(|(i, out)| {
            let x = i % w + pad;
            let y = i / w + pad;
            let j = y * filter.w + x;
            let mut c = match &spread {
                Some(spread) => spread.at(filter, background, x, y),
                None => filter.background(background, x, y),
            };
            for layer in layers {
                if !inside_expanded(layer.bounds, x, y, pad) {
                    continue;
                }
                let a = filter.foreground(&layer.pixels, x, y, plane_depth(layer.plane_y, rays[j]));
                for k in 0..3 {
                    c[k] = a[k] + c[k] * (1. - a[3]);
                }
            }
            for k in 0..3 {
                out[k] = self.srgb[(c[k].clamp(0., 1.) * 65535.).round() as usize];
            }
        });
        rgb
    }

    /// Draws the animations over the static `base`. While the base holds, only the screen
    /// rectangles a frame change touches are redrawn: last frame's are restored from the base and
    /// this frame's composited, with depth, IDs and autofocus kept in step.
    fn overlay(
        &self,
        cam: &Camera,
        w: usize,
        h: usize,
        focus: bool,
        base: Arc<Frame>,
        cache: &mut RenderCache,
    ) -> Arc<Frame> {
        let frames: Vec<usize> = self.animations.iter().map(|a| a.index(cam.time)).collect();
        if cache.animations.len() != self.animations.len() {
            cache.animations = self
                .animations
                .iter()
                .map(|_| Playing {
                    layer: None,
                    rects: Vec::new(),
                })
                .collect();
            cache.out = None;
        }
        let same_base = cache
            .out
            .as_ref()
            .is_some_and(|(b, _)| Arc::ptr_eq(b, &base));
        let same_frames = cache
            .animations
            .iter()
            .zip(&frames)
            .all(|(p, &f)| p.layer.as_ref().is_some_and(|(at, _)| *at == f));
        if same_base && same_frames {
            return cache.out.as_ref().unwrap().1.clone();
        }
        for ((a, playing), &f) in self
            .animations
            .iter()
            .zip(&mut cache.animations)
            .zip(&frames)
        {
            if playing.layer.as_ref().is_some_and(|(at, _)| *at == f) {
                continue;
            }
            match a.decode(f) {
                Ok(layer) => playing.layer = Some((f, layer)),
                Err(e) => eprintln!("Animation {} frame {f}: {e:#}", a.name),
            }
        }
        let mut out = match (same_base, cache.out.take()) {
            (true, Some((_, out))) => out,
            _ => base.clone(),
        };
        let previous = same_base.then_some(Arc::as_ptr(&out) as usize);
        let o = Arc::make_mut(&mut out);
        let mut touched: Vec<[usize; 4]> = Vec::new();
        if same_base {
            for playing in &cache.animations {
                for &[x0, y0, x1, y1] in &playing.rects {
                    for y in y0..y1 {
                        let (i, j) = (y * w + x0, y * w + x1);
                        o.rgb[i * 3..j * 3].copy_from_slice(&base.rgb[i * 3..j * 3]);
                        o.depth[i..j].copy_from_slice(&base.depth[i..j]);
                        o.ids[i..j].copy_from_slice(&base.ids[i..j]);
                    }
                    touched.push([x0, y0, x1, y1]);
                }
            }
        }
        let view = View::new(cam, w, h, focus);
        for playing in &mut cache.animations {
            playing.rects.clear();
            let Some((_, layer)) = &playing.layer else {
                continue;
            };
            for cut in &layer.faces {
                let Some(rect) = view.rect(&self.faces[cut.face], cut, w, h) else {
                    continue;
                };
                self.draw(layer, rect, &view, o, w);
                playing.rects.push(rect);
                touched.push(rect);
            }
        }
        // Autofocus samples the middle tenth; refresh it when a redrawn rectangle reaches it.
        let window = [w * 9 / 20, h * 9 / 20, w * 11 / 20, h * 11 / 20];
        if touched
            .iter()
            .any(|r| r[0] < window[2] && r[2] > window[0] && r[1] < window[3] && r[3] > window[1])
        {
            o.af_distance = af_median(&o.depth, w, window);
        }
        o.since = previous.map(|p| (p, touched));
        cache.out = Some((base, out.clone()));
        out
    }

    /// Composites one animation cutout's pixels inside `rect` over the frame.
    fn draw(&self, layer: &Layer, rect: [usize; 4], view: &View, o: &mut Frame, w: usize) {
        let [x0, y0, x1, y1] = rect;
        // The rect already reaches max_radius past the cutout's crop, so samples beyond it would
        // only find empty pixels: gather just the rect.
        let m = 0;
        let (lx0, ly0) = (x0 + view.pad - m, y0 + view.pad - m);
        let (lw, lh) = (x1 - x0 + 2 * m, y1 - y0 + 2 * m);
        let local: Vec<Pixel> = (0..lw * lh)
            .into_par_iter()
            .map(|i| self.cutout(layer, view.ray(self, lx0 + i % lw, ly0 + i / lw)))
            .collect();
        let filter = view.filter(lw, lh);
        // Blur is smooth, so evaluate it on a half-resolution grid (as the background does) and
        // interpolate; pixels nearly in focus stay exact.
        let (gw, gh) = (lw.div_ceil(2), lh.div_ceil(2));
        let grid: Vec<[f32; 4]> = if view.focus {
            (0..gw * gh)
                .into_par_iter()
                .map(|i| {
                    let (gx, gy) = ((i % gw) * 2, (i / gw) * 2);
                    let ray = view.ray(self, lx0 + gx, ly0 + gy);
                    filter.animal(&local, gx, gy, plane_depth(layer.plane_y, ray))
                })
                .collect()
        } else {
            Vec::new()
        };
        // Per row: each pixel's colour, and its depth where the animal takes the pixel over.
        type Row = (usize, Vec<([u8; 3], Option<f32>)>);
        let rows: Vec<Row> = (y0..y1)
            .into_par_iter()
            .map(|y| {
                let row = (x0..x1)
                    .map(|x| {
                        let (lx, ly) = (x - x0 + m, y - y0 + m);
                        let ray = view.ray(self, x + view.pad, y + view.pad);
                        let center = local[ly * lw + lx];
                        let plane = plane_depth(layer.plane_y, ray);
                        let a = if !view.focus
                            || filter.radius(if center.rgba[3] > 0. { center.z } else { plane })
                                < 0.75
                        {
                            center.rgba
                        } else {
                            upsample_blur(&grid, gw, gh, 2, lx, ly, |_, _| true)
                                .unwrap_or(center.rgba)
                        };
                        let i = y * w + x;
                        let mut c = [0.; 3];
                        for k in 0..3 {
                            c[k] = a[k] + self.linear[o.rgb[i * 3 + k] as usize] * (1. - a[3]);
                        }
                        let rgb = c.map(|v| self.srgb[(v.clamp(0., 1.) * 65535.).round() as usize]);
                        // The animal itself (not its shadow on the ground) takes over depth and ID.
                        let z = (center.rgba[3] > 0.5
                            && center.z < o.depth[i]
                            && !compatible(center.z, o.depth[i]))
                        .then_some(center.z);
                        (rgb, z)
                    })
                    .collect();
                (y, row)
            })
            .collect();
        for (y, row) in rows {
            for (x, (rgb, z)) in (x0..x1).zip(row) {
                let i = y * w + x;
                o.rgb[i * 3..i * 3 + 3].copy_from_slice(&rgb);
                if let Some(z) = z {
                    o.depth[i] = z;
                    o.ids[i] = layer.id;
                }
            }
        }
    }
}

/// The camera's view, as the base render frames it, for placing animation cutouts.
struct View {
    f: V,
    r: V,
    u: V,
    w: usize,
    h: usize,
    tan: f32,
    focus: bool,
    pad: usize,
    max_radius: f32,
    inv_focal: f32,
    scale: f32,
}
impl View {
    fn new(cam: &Camera, w: usize, h: usize, focus: bool) -> Self {
        let (sp, cp) = cam.actual.pan.to_radians().sin_cos();
        let (st, ct) = cam.actual.tilt.to_radians().sin_cos();
        let f = [sp * ct, cp * ct, st];
        let r = [cp, -sp, 0.];
        let max_radius = (12. * w as f32 / 640.).min(48.);
        let pad = if focus {
            max_radius.ceil() as usize + 2
        } else {
            0
        };
        Self {
            f,
            r,
            u: cross(r, f),
            w,
            h,
            tan: (cam.actual.fov().to_radians() * 0.5).tan(),
            focus,
            pad,
            max_radius,
            inv_focal: 1. / cam.actual.focus_distance(),
            scale: cam.actual.optics.defocus_scale
                * (cam.actual.optics.wide_fov_degrees / cam.actual.fov())
                * w as f32
                / 640.,
        }
    }
    /// The ray through padded pixel (px, py), as `render_base` casts it (without antialiasing's
    /// footprint, which only the background's colour uses).
    fn ray(&self, scene: &Scene, px: usize, py: usize) -> Ray {
        let (w, h) = (self.w as f32, self.h as f32);
        let x = px as f32 - self.pad as f32;
        let y = py as f32 - self.pad as f32;
        let a = (2. * (x + 0.5) / w - 1.) * self.tan;
        let b = (1. - 2. * (y + 0.5) / h) * self.tan * h / w;
        let inv = 1. / (1. + a * a + b * b).sqrt();
        scene.ray(
            std::array::from_fn(|k| (self.f[k] + a * self.r[k] + b * self.u[k]) * inv),
            inv,
            0.,
        )
    }
    fn filter(&self, w: usize, h: usize) -> Filter<'static> {
        Filter {
            w,
            h,
            inv_focal: self.inv_focal,
            scale: self.scale,
            max_radius: self.max_radius,
            tiers: original_tiers(),
            boost: false,
            nearest: false,
        }
    }
    /// The screen rectangle (x0, y0, x1, y1) a cutout can cover, from its crop's corners, with
    /// room for blur; None when it's off screen. The crop's outline is clipped where it passes
    /// behind the camera, so a cutout wholly behind takes nothing and one partly behind only what
    /// lies in front.
    fn rect(&self, face: &Face, cut: &Cutout, w: usize, h: usize) -> Option<[usize; 4]> {
        let [cx, cy, cw, ch] = cut.crop.map(|v| v as f32);
        let n = cut.size as f32;
        let corner = |px: f32, py: f32| -> V {
            let (a, b) = (2. * px / n - 1., 1. - 2. * py / n);
            std::array::from_fn(|k| face.f[k] + a * face.r[k] + b * face.u[k])
        };
        // The outline in order round the crop, clipped to in front of the camera (z >= NEAR).
        const NEAR: f32 = 1e-3;
        let outline = [
            corner(cx, cy),
            corner(cx + cw, cy),
            corner(cx + cw, cy + ch),
            corner(cx, cy + ch),
        ];
        let mut front: Vec<V> = Vec::with_capacity(8);
        for i in 0..4 {
            let (p, q) = (outline[i], outline[(i + 1) % 4]);
            let (zp, zq) = (dot(p, self.f), dot(q, self.f));
            if zp >= NEAR {
                front.push(p);
            }
            if (zp >= NEAR) != (zq >= NEAR) {
                let t = (NEAR - zp) / (zq - zp);
                front.push(std::array::from_fn(|k| p[k] + (q[k] - p[k]) * t));
            }
        }
        let (mut lo, mut hi) = ([f32::MAX; 2], [f32::MIN; 2]);
        for d in front {
            let z = dot(d, self.f).max(NEAR);
            let x = (dot(d, self.r) / z / self.tan + 1.) * 0.5 * w as f32 - 0.5;
            let y =
                (1. - dot(d, self.u) / z / (self.tan * h as f32 / w as f32)) * 0.5 * h as f32 - 0.5;
            lo = [lo[0].min(x), lo[1].min(y)];
            hi = [hi[0].max(x), hi[1].max(y)];
        }
        let margin = if self.focus {
            self.max_radius.ceil() + 2.
        } else {
            2.
        };
        let x0 = (lo[0] - margin).floor().max(0.) as usize;
        let y0 = (lo[1] - margin).floor().max(0.) as usize;
        let x1 = ((hi[0] + margin).ceil().max(0.) as usize).min(w);
        let y1 = ((hi[1] + margin).ceil().max(0.) as usize).min(h);
        (x1 > x0 && y1 > y0).then_some([x0, y0, x1, y1])
    }
}

fn af_median(depth: &[f32], w: usize, [x0, y0, x1, y1]: [usize; 4]) -> f32 {
    let mut af: Vec<f32> = (y0..y1)
        .flat_map(|y| (x0..x1).map(move |x| depth[y * w + x]))
        .filter(|&z| z > 0. && z < 1000.)
        .collect();
    if af.is_empty() {
        return 1000.;
    }
    let middle = af.len() / 2;
    *af.select_nth_unstable_by(middle, f32::total_cmp).1
}
fn plane_depth(y: f32, ray: Ray) -> f32 {
    if ray.d[1] > 0.0001 {
        y / ray.d[1] * ray.inv
    } else {
        1e8
    }
}
fn alpha_bounds(pixels: &[Pixel], w: usize) -> Option<[usize; 4]> {
    let mut b = [w, pixels.len() / w, 0, 0];
    let mut any = false;
    for (i, p) in pixels.iter().enumerate() {
        if p.rgba[3] > 0.001 {
            let x = i % w;
            let y = i / w;
            b[0] = b[0].min(x);
            b[1] = b[1].min(y);
            b[2] = b[2].max(x);
            b[3] = b[3].max(y);
            any = true;
        }
    }
    any.then_some(b)
}
fn inside_expanded(b: Option<[usize; 4]>, x: usize, y: usize, pad: usize) -> bool {
    b.is_some_and(|b| {
        x >= b[0].saturating_sub(pad)
            && y >= b[1].saturating_sub(pad)
            && x <= b[2] + pad
            && y <= b[3] + pad
    })
}
fn aperture_taps<const N: usize>() -> [[f32; 2]; N] {
    std::array::from_fn(|i| {
        let r = ((i as f32 + 0.5) / N as f32).sqrt();
        let a = i as f32 * 2.3999631;
        let (s, c) = a.sin_cos();
        [r * c, r * s]
    })
}
/// Sample discs by the largest blur radius (in pixels) each serves; the last serves any larger.
type Tiers = [(f32, Vec<[f32; 2]>)];
/// The fast blur's discs: 8, 12 and 24 samples.
fn original_tiers() -> &'static Tiers {
    static TIERS: std::sync::OnceLock<Vec<(f32, Vec<[f32; 2]>)>> = std::sync::OnceLock::new();
    TIERS.get_or_init(|| {
        vec![
            (3., aperture_taps::<8>().to_vec()),
            (8., aperture_taps::<12>().to_vec()),
            (f32::INFINITY, aperture_taps::<24>().to_vec()),
        ]
    })
}
/// Denser discs, about one sample per 4 square pixels of the disc up to 128, so a large blur is
/// smooth rather than speckled or ringed. Dense enough to read one pixel per sample.
fn smooth_tiers() -> &'static Tiers {
    static TIERS: std::sync::OnceLock<Vec<(f32, Vec<[f32; 2]>)>> = std::sync::OnceLock::new();
    TIERS.get_or_init(|| {
        vec![
            (2., aperture_taps::<16>().to_vec()),
            (4., aperture_taps::<24>().to_vec()),
            (6., aperture_taps::<32>().to_vec()),
            (10., aperture_taps::<64>().to_vec()),
            (f32::INFINITY, aperture_taps::<128>().to_vec()),
        ]
    })
}
/// Near-white linear colour pushed brighter, so a highlight spread by the blur stays bright: an
/// 8-bit scene has clipped its highlights, which a lens would open into bright discs. Premultiplied
/// colour keeps its alpha.
fn boost(c: [f32; 4]) -> [f32; 4] {
    let a = c[3].max(1e-4);
    let luma = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / a;
    if luma <= 0.7 {
        return c;
    }
    let t = ((luma - 0.7) / 0.3).min(1.);
    let k = 1. + 5. * t * t;
    [c[0] * k, c[1] * k, c[2] * k, c[3]]
}
struct Filter<'a> {
    w: usize,
    h: usize,
    inv_focal: f32,
    scale: f32,
    max_radius: f32,
    tiers: &'a Tiers,
    /// Brighten near-white samples (`boost`) inside the blur.
    boost: bool,
    /// Read the nearest pixel per sample, not the four around it: for discs dense enough not to
    /// need it.
    nearest: bool,
}
impl Filter<'_> {
    fn samples(&self, r: f32) -> &[[f32; 2]] {
        let tier = self
            .tiers
            .iter()
            .find(|(max, _)| r <= *max)
            .unwrap_or(&self.tiers[self.tiers.len() - 1]);
        &tier.1
    }
    fn sample(&self, p: &Pixel) -> [f32; 4] {
        if self.boost { boost(p.rgba) } else { p.rgba }
    }
    fn radius(&self, z: f32) -> f32 {
        ((1. / z.max(0.1) - self.inv_focal).abs() * self.scale).min(self.max_radius)
    }
    fn background(&self, src: &[Pixel], x: usize, y: usize) -> [f32; 4] {
        let center = src[y * self.w + x];
        let r = self.radius(center.z);
        if r < 0.35 {
            return center.rgba;
        }
        let mut sum = [0.; 4];
        let mut weight = 0.;
        for &[dx, dy] in self.samples(r) {
            let sx = x as f32 + dx * r;
            let sy = y as f32 + dy * r;
            // Check every bilinear contributor's depth, not only the nearest tap.
            self.contributors(sx, sy, |j, w| {
                let p = src[j];
                if compatible(center.z, p.z) {
                    let c = self.sample(&p);
                    for (k, s) in sum.iter_mut().enumerate() {
                        *s += c[k] * w;
                    }
                    weight += w;
                }
            });
        }
        if weight > 0. {
            sum.map(|v| v / weight)
        } else {
            center.rgba
        }
    }
    fn foreground(&self, src: &[Pixel], x: usize, y: usize, plane_z: f32) -> [f32; 4] {
        let center = src[y * self.w + x];
        let z = if center.rgba[3] > 0.99 {
            center.z
        } else {
            plane_z
        };
        let r = self.radius(z);
        if r < 0.35 {
            return center.rgba;
        }
        let mut sum = [0.; 4];
        for &[dx, dy] in self.samples(r) {
            self.contributors(x as f32 + dx * r, y as f32 + dy * r, |j, w| {
                let p = src[j];
                if p.rgba[3] > 0. && compatible(z, p.z) {
                    let c = self.sample(&p);
                    for (k, s) in sum.iter_mut().enumerate() {
                        *s += c[k] * w;
                    }
                }
            });
        }
        // Transparent samples remain in the denominator: RGB and coverage spread together.
        sum.map(|v| v / self.samples(r).len() as f32)
    }
    /// Defocus for an animation cutout: an animal and the shadow it casts are one compact thing,
    /// so unlike `foreground` no sample is rejected for its depth (that would eat soft edges and
    /// ground shadow, which lie off any one plane). The radius follows the pixel's own depth.
    fn animal(&self, src: &[Pixel], x: usize, y: usize, plane_z: f32) -> [f32; 4] {
        let center = src[y * self.w + x];
        let r = self.radius(if center.rgba[3] > 0. {
            center.z
        } else {
            plane_z
        });
        if r < 0.35 {
            return center.rgba;
        }
        let mut sum = [0.; 4];
        for &[dx, dy] in self.samples(r) {
            self.contributors(x as f32 + dx * r, y as f32 + dy * r, |j, w| {
                let p = src[j];
                for (k, s) in sum.iter_mut().enumerate() {
                    *s += p.rgba[k] * w;
                }
            });
        }
        sum.map(|v| v / self.samples(r).len() as f32)
    }
    fn contributors(&self, x: f32, y: f32, mut apply: impl FnMut(usize, f32)) {
        let x = x.clamp(0., (self.w - 1) as f32);
        let y = y.clamp(0., (self.h - 1) as f32);
        if self.nearest {
            apply(y.round() as usize * self.w + x.round() as usize, 1.);
            return;
        }
        let x0 = x as usize;
        let y0 = y as usize;
        let x1 = (x0 + 1).min(self.w - 1);
        let y1 = (y0 + 1).min(self.h - 1);
        let tx = x - x0 as f32;
        let ty = y - y0 as f32;
        apply(y0 * self.w + x0, (1. - tx) * (1. - ty));
        apply(y0 * self.w + x1, tx * (1. - ty));
        apply(y1 * self.w + x0, (1. - tx) * ty);
        apply(y1 * self.w + x1, tx * ty);
    }
}
/// Blur by spreading (scatter, computed as a gather): each pixel lays its colour over its own
/// blur disc, and a pixel collects what reaches it from every neighbour whose disc covers it. The
/// gather above only reaches as far as a pixel's own blur and drops other depths, so an
/// out-of-focus object kept a hard outline against what lay behind it.
struct Spread {
    radius: Vec<f32>,
    /// The largest blur radius that can reach each tile.
    reach: Vec<f32>,
    tiles_wide: usize,
}
const SPREAD_TILE: usize = 16;
impl Spread {
    fn new(filter: &Filter, background: &[Pixel]) -> Self {
        let (w, h) = (filter.w, filter.h);
        let radius: Vec<f32> = background.par_iter().map(|p| filter.radius(p.z)).collect();
        let (tw, th) = (w.div_ceil(SPREAD_TILE), h.div_ceil(SPREAD_TILE));
        let mut most = vec![0f32; tw * th];
        for y in 0..h {
            for x in 0..w {
                let t = (y / SPREAD_TILE) * tw + x / SPREAD_TILE;
                most[t] = most[t].max(radius[y * w + x]);
            }
        }
        // A tile can be reached from as far as the largest blur radius.
        let span = (filter.max_radius / SPREAD_TILE as f32).ceil() as usize + 1;
        let reach = (0..tw * th)
            .into_par_iter()
            .map(|t| {
                let (tx, ty) = (t % tw, t / tw);
                let mut m = 0f32;
                for y in ty.saturating_sub(span)..(ty + span + 1).min(th) {
                    for x in tx.saturating_sub(span)..(tx + span + 1).min(tw) {
                        m = m.max(most[y * tw + x]);
                    }
                }
                m
            })
            .collect();
        Self {
            radius,
            reach,
            tiles_wide: tw,
        }
    }
    /// The colour at (x, y). A neighbour's colour arrives if its blur disc covers (x, y), weighted
    /// by its share of that disc (1/r²): one behind (x, y) reaches only as far as (x, y)'s own blur.
    fn at(&self, filter: &Filter, background: &[Pixel], x: usize, y: usize) -> [f32; 4] {
        let (w, h) = (filter.w, filter.h);
        let j = y * w + x;
        let here = background[j];
        let r_here = self.radius[j];
        let search = self.reach[(y / SPREAD_TILE) * self.tiles_wide + x / SPREAD_TILE].max(r_here);
        if search < 0.35 {
            return here.rgba;
        }
        let taps = smooth_tiers()
            .iter()
            .find(|(max, _)| search <= *max)
            .map_or(&smooth_tiers()[smooth_tiers().len() - 1].1, |t| &t.1);
        // Each tap stands for search²/N of the disc (in units of π); this pixel for one pixel.
        let area = search * search / taps.len() as f32;
        let own = 1. / r_here.max(1.).powi(2);
        let c = filter.sample(&here);
        let mut sum = [c[0] * own, c[1] * own, c[2] * own];
        let mut weight = own;
        for &[dx, dy] in taps {
            let (ox, oy) = (dx * search, dy * search);
            let sx = (x as f32 + ox).round().clamp(0., (w - 1) as f32) as usize;
            let sy = (y as f32 + oy).round().clamp(0., (h - 1) as f32) as usize;
            let s = sy * w + sx;
            if s == j {
                continue;
            }
            let there = &background[s];
            let behind = there.z > here.z && !compatible(here.z, there.z);
            let r = if behind {
                self.radius[s].min(r_here)
            } else {
                self.radius[s]
            };
            let covers = (r - (ox * ox + oy * oy).sqrt() + 0.5).clamp(0., 1.);
            if covers <= 0. {
                continue;
            }
            let wgt = covers * area / r.max(1.).powi(2);
            let c = filter.sample(there);
            for k in 0..3 {
                sum[k] += c[k] * wgt;
            }
            weight += wgt;
        }
        [sum[0] / weight, sum[1] / weight, sum[2] / weight, 1.]
    }
}
/// log2 to within about 0.005, plenty for choosing a mip level, without libm's cost per pixel.
fn fast_log2(x: f32) -> f32 {
    let bits = x.to_bits();
    let exponent = ((bits >> 23) & 0xff) as i32 - 127;
    let m = f32::from_bits((bits & 0x007f_ffff) | 0x3f80_0000);
    exponent as f32 + (-0.344_848_43 * m + 2.024_665_8) * m - 1.674_877_6
}
/// See `Scene::axis_faces`.
fn axis_faces(faces: &[Face]) -> Option<[[usize; 2]; 3]> {
    let mut axes = [[usize::MAX; 2]; 3];
    for (i, face) in faces.iter().enumerate() {
        let k = (0..3).find(|&k| {
            (face.f[k].abs() - 1.).abs() < 1e-6 && (0..3).all(|j| j == k || face.f[j].abs() < 1e-6)
        })?;
        axes[k][usize::from(face.f[k] < 0.)] = i;
    }
    axes.iter()
        .all(|a| a.iter().all(|&i| i != usize::MAX))
        .then_some(axes)
}
fn compatible(a: f32, b: f32) -> bool {
    (a - b).abs() <= 0.02 + 0.05 * a.min(b)
}

// Linear-light box mipmaps avoid dark halos around fine wires and leaves.
fn color_mips(base: &RgbImage) -> Vec<RgbImage> {
    let linear: [f32; 256] = std::array::from_fn(|i| {
        let x = i as f32 / 255.;
        if x <= 0.04045 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        }
    });
    let srgb: Vec<u8> = (0..=65535)
        .map(|i| {
            let x = i as f32 / 65535.;
            let s = if x <= 0.0031308 {
                12.92 * x
            } else {
                1.055 * x.powf(1. / 2.4) - 0.055
            };
            (s * 255.).round() as u8
        })
        .collect();
    let mut result: Vec<RgbImage> = Vec::new();
    loop {
        let src = result.last().unwrap_or(base);
        if src.width() < 2 {
            break;
        }
        let n = src.width() / 2;
        let mut next = RgbImage::new(n, n);
        next.as_mut()
            .par_chunks_mut(3)
            .enumerate()
            .for_each(|(i, out)| {
                let x = (i as u32 % n) * 2;
                let y = (i as u32 / n) * 2;
                for k in 0..3 {
                    let sum = linear[src.get_pixel(x, y)[k] as usize]
                        + linear[src.get_pixel(x + 1, y)[k] as usize]
                        + linear[src.get_pixel(x, y + 1)[k] as usize]
                        + linear[src.get_pixel(x + 1, y + 1)[k] as usize];
                    out[k] = srgb[(sum * 0.25 * 65535.).round() as usize];
                }
            });
        result.push(next);
    }
    result
}

/// Bilinear from a grid of every `step`th pixel, over the grid points `accept` takes.
fn upsample_blur(
    cache: &[[f32; 4]],
    w: usize,
    h: usize,
    step: usize,
    x: usize,
    y: usize,
    accept: impl Fn(usize, usize) -> bool,
) -> Option<[f32; 4]> {
    let (x0, y0) = (x / step, y / step);
    let (x1, y1) = ((x0 + 1).min(w - 1), (y0 + 1).min(h - 1));
    let (tx, ty) = (
        (x % step) as f32 / step as f32,
        (y % step) as f32 / step as f32,
    );
    let mut sum = [0.; 4];
    let mut total = 0.;
    for (sx, sy, weight) in [
        (x0, y0, (1. - tx) * (1. - ty)),
        (x1, y0, tx * (1. - ty)),
        (x0, y1, (1. - tx) * ty),
        (x1, y1, tx * ty),
    ] {
        if weight > 0. && accept(sx, sy) {
            for k in 0..4 {
                sum[k] += cache[sy * w + sx][k] * weight;
            }
            total += weight;
        }
    }
    (total > 0.).then(|| sum.map(|v| v / total))
}
