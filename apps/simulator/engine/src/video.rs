//! Stream profiles, and the video variants clients ask for with them.
//!
//! A profile is what an Axis camera keeps: a name, a description and a parameter string in the
//! camera's own URL syntax (`resolution=1920x1080&fps=30&videokeyframeinterval=60`). A client
//! names one with `streamprofile=` and may override any of its parameters in the same URL.
//!
//! What a request resolves to is a `Video`: size, rate, keyframe interval and bitrate, which is
//! exactly what one encoder produces. The camera's own output is the default `Video` and is
//! always available. Any other is a variant: the renderer derives its pictures from the frame it
//! renders anyway (downscaled, or the render grows to the largest size a client needs), and an
//! encoder for it runs only while a client holds a `Lease` on it. Variants are capped, so a
//! client can't make a small host render and encode without bound.
use crate::h264;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};

/// Axis cameras hold 26 profiles at most (`maxProfiles` in `streamprofile.cgi`).
pub const MAX_PROFILES: usize = 26;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamProfile {
    /// `A-Z a-z 0-9 - _`, as the camera allows.
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// Stream parameters in the camera's URL syntax, e.g. `resolution=1920x1080&fps=30`.
    /// Parameters left out take the camera's defaults.
    #[serde(default)]
    pub parameters: String,
}

impl StreamProfile {
    pub fn new(name: &str, description: &str, parameters: &str) -> Self {
        Self {
            name: name.into(),
            description: description.into(),
            parameters: parameters.into(),
        }
    }
    /// The profiles a camera with this output starts with: `stream`, the output itself (it
    /// names no size or rate, so it follows the output and costs nothing extra); `hq`, full HD
    /// (or the output, if larger) at twice the bitrate; and `lq`, half the output's width and
    /// height at up to 15 fps. echocontroller2 asks for `stream`, `hq` and `lq`.
    pub fn defaults(width: usize, height: usize, fps: u32) -> Vec<Self> {
        let hd = if width * height >= 1920 * 1080 {
            (width, height)
        } else {
            (1920, 1080)
        };
        let lq = ((width / 4).max(16) * 2, (height / 4).max(16) * 2);
        let hq_kbps = default_bitrate(hd.0, hd.1) * 2 / 1000;
        vec![
            Self::new("stream", "The camera's own output", "videocodec=h264"),
            Self::new(
                "hq",
                "High quality",
                &format!(
                    "videocodec=h264&resolution={}x{}&videomaxbitrate={hq_kbps}",
                    hd.0, hd.1
                ),
            ),
            Self::new(
                "lq",
                "Low bandwidth",
                &format!(
                    "videocodec=h264&resolution={}x{}&fps={}",
                    lq.0,
                    lq.1,
                    fps.min(15)
                ),
            ),
        ]
    }
    /// The defaults with `profiles` laid over them by name: a profile of the same name replaces
    /// the default one, others are added.
    pub fn merged(width: usize, height: usize, fps: u32, profiles: &[StreamProfile]) -> Vec<Self> {
        let mut all = Self::defaults(width, height, fps);
        for p in profiles {
            match all.iter_mut().find(|d| d.name == p.name) {
                Some(d) => *d = p.clone(),
                None => all.push(p.clone()),
            }
        }
        all
    }
}

/// Checks names (unique, the camera's character set) and that every parameter string parses.
pub fn validate_profiles(profiles: &[StreamProfile]) -> Result<()> {
    ensure!(
        profiles.len() <= MAX_PROFILES,
        "At most {MAX_PROFILES} stream profiles"
    );
    for (i, p) in profiles.iter().enumerate() {
        ensure!(
            !p.name.is_empty()
                && p.name.len() <= 64
                && p.name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
            "Stream profile name {:?}: use 1–64 of A-Z a-z 0-9 - _",
            p.name
        );
        ensure!(
            !profiles[..i].iter().any(|q| q.name == p.name),
            "Two stream profiles are named {}",
            p.name
        );
        Request::parse(&p.parameters).with_context(|| format!("Stream profile {}", p.name))?;
    }
    Ok(())
}

/// Video parameters as a client gave them, any of which may be missing.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Request {
    pub resolution: Option<(usize, usize)>,
    /// `fps=0` asks for the camera's full rate, which is the default anyway.
    pub fps: Option<u32>,
    pub keyframe_interval: Option<u32>,
    /// kbit/s, from `videomaxbitrate` (or `videoabrtargetbitrate`).
    pub bitrate_kbps: Option<u32>,
    /// 0–100, higher compresses harder.
    pub compression: Option<u8>,
}

impl Request {
    /// Reads one parameter. Returns whether it's a video parameter at all; an invalid value of
    /// one is an error. Parameters that don't change the picture (`camera=1`, `audio`, overlay
    /// text…) are the caller's to accept or refuse.
    pub fn set(&mut self, key: &str, value: &str) -> Result<bool> {
        match key {
            "resolution" => self.resolution = Some(resolution(value)?),
            "fps" => {
                // Axis takes an integer or a fraction (`25/2`); the encoders run at whole rates.
                let fps = match value.split_once('/') {
                    Some((n, d)) => {
                        let (n, d): (f64, f64) = (n.parse()?, d.parse()?);
                        ensure!(d > 0., "fps: zero denominator");
                        (n / d).ceil() as i64
                    }
                    None => value.parse::<i64>()?,
                };
                ensure!((0..=120).contains(&fps), "fps must be 0..120");
                self.fps = (fps > 0).then_some(fps as u32);
            }
            "videokeyframeinterval" => {
                let n: u32 = value.parse()?;
                ensure!(
                    (1..=1023).contains(&n),
                    "videokeyframeinterval must be 1..1023 frames"
                );
                self.keyframe_interval = Some(n);
            }
            "videomaxbitrate" | "videoabrtargetbitrate" => {
                let n: u32 = value.parse()?;
                ensure!(n <= 50_000, "{key} must be 0..50000 kbit/s");
                // 0 is "no limit" on a camera: the default budget.
                self.bitrate_kbps = (n > 0).then_some(n);
            }
            "compression" => {
                let n: u8 = value.parse()?;
                ensure!(n <= 100, "compression must be 0..100");
                self.compression = Some(n);
            }
            // RTSP sends H.264 and MJPEG sends JPEG whichever a profile names.
            "videocodec" => ensure!(
                matches!(value, "h264" | "jpeg"),
                "Only videocodec=h264 or jpeg is supported"
            ),
            _ => return Ok(false),
        }
        Ok(true)
    }

    /// A profile's parameter string; anything that isn't a video parameter is ignored, as a
    /// camera keeps overlay and audio settings in profiles too.
    pub fn parse(parameters: &str) -> Result<Self> {
        let mut request = Self::default();
        let pairs: Vec<(String, String)> =
            serde_urlencoded::from_str(parameters).context("Parameters must be key=value&…")?;
        for (k, v) in &pairs {
            request.set(k, v).with_context(|| format!("{k}={v}"))?;
        }
        Ok(request)
    }

    /// The video this asks for, with the camera's defaults for what it leaves out. A smaller
    /// picture gets the budget that size gets by default; `compression` scales that budget
    /// (30, a camera's default, leaves it as it is).
    pub fn resolve(&self, default: &Video) -> Video {
        let (width, height) = self.resolution.unwrap_or((default.width, default.height));
        let fps = self.fps.unwrap_or(default.fps);
        let bitrate = match (self.bitrate_kbps, self.compression) {
            (Some(kbps), _) => kbps * 1000,
            (None, Some(c)) => {
                let scaled =
                    default_bitrate(width, height) as f64 * 2f64.powf((30. - c as f64) / 15.);
                (scaled.round() as u32).clamp(100_000, 20_000_000)
            }
            (None, None) => default_bitrate(width, height),
        };
        Video {
            width,
            height,
            fps,
            keyframe_interval: self.keyframe_interval.unwrap_or(fps * 2),
            bitrate,
        }
    }
}

/// `WxH`, even and within what the renderer draws.
pub(crate) fn resolution(value: &str) -> Result<(usize, usize)> {
    let (w, h) = value
        .split_once('x')
        .context("resolution must be WIDTHxHEIGHT")?;
    let (w, h): (usize, usize) = (w.parse()?, h.parse()?);
    ensure!(
        (32..=4096).contains(&w) && (32..=2160).contains(&h) && w % 2 == 0 && h % 2 == 0,
        "resolution must be even, 32..4096 x 32..2160"
    );
    Ok((w, h))
}

/// What one encoder produces.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
pub struct Video {
    pub width: usize,
    pub height: usize,
    pub fps: u32,
    /// Frames from one keyframe to the next.
    pub keyframe_interval: u32,
    /// Bits per second.
    pub bitrate: u32,
}

impl Video {
    /// The camera's own output: a keyframe every two seconds and `bitrate` bits per second, or
    /// without one a budget near a real Axis's.
    pub fn output(width: usize, height: usize, fps: u32, bitrate: Option<u32>) -> Self {
        Self {
            width,
            height,
            fps,
            keyframe_interval: fps * 2,
            bitrate: bitrate.unwrap_or_else(|| default_bitrate(width, height)),
        }
    }
}

/// A 720p camera's budget, near what a real Axis sends; the FFmpeg path uses the same.
pub(crate) fn default_bitrate(width: usize, height: usize) -> u32 {
    if width * height >= 1280 * 720 {
        3_000_000
    } else {
        1_000_000
    }
}

/// What a variant feeds.
pub(crate) enum Sink {
    /// An encoder, for RTSP.
    H264(h264::Stream),
    /// The latest picture as RGB, for MJPEG clients at this size.
    Picture(Mutex<Option<Arc<Vec<u8>>>>),
}

pub(crate) struct Variant {
    pub width: usize,
    pub height: usize,
    /// Pictures are made no faster than this.
    pub fps: u32,
    pub sink: Sink,
    /// The renderer's bookkeeping: which frame it last derived a picture from, and when.
    pub last: Mutex<Option<(Arc<crate::Frame>, Instant)>>,
}

impl Variant {
    pub fn video(&self) -> Option<Video> {
        match &self.sink {
            Sink::H264(s) => Some(s.feed.video),
            Sink::Picture(_) => None,
        }
    }
}

/// The variants clients hold now, each with its count of leases.
pub(crate) struct Variants {
    list: Mutex<Vec<(Arc<Variant>, usize)>>,
    pub max: usize,
}

/// A client's hold on a variant; the variant stops when its last lease drops.
pub(crate) struct Lease {
    variants: Arc<Variants>,
    pub variant: Arc<Variant>,
}

/// Every variant slot is taken.
#[derive(Debug)]
pub(crate) struct Busy;

impl Variants {
    pub fn new(max: usize) -> Arc<Self> {
        Arc::new(Self {
            list: Mutex::new(Vec::new()),
            max,
        })
    }

    /// What the renderer feeds this tick. Empty, and nearly free, when nobody asked for a variant.
    pub fn active(&self) -> Vec<Arc<Variant>> {
        self.list
            .lock()
            .unwrap()
            .iter()
            .map(|(v, _)| v.clone())
            .collect()
    }

    /// An encoder for `video`, shared with any client already watching the same.
    pub fn h264(self: &Arc<Self>, video: Video) -> Result<Lease> {
        self.lease(
            |v| v.video() == Some(video),
            || {
                Ok(Variant {
                    width: video.width,
                    height: video.height,
                    fps: video.fps,
                    sink: Sink::H264(h264::Stream::start(video)?),
                    last: Mutex::new(None),
                })
            },
        )
    }

    /// Pictures at `width`×`height`, shared with any MJPEG client already at that size.
    pub fn picture(self: &Arc<Self>, width: usize, height: usize) -> Result<Lease> {
        self.lease(
            |v| matches!(v.sink, Sink::Picture(_)) && (v.width, v.height) == (width, height),
            || {
                Ok(Variant {
                    width,
                    height,
                    fps: 30,
                    sink: Sink::Picture(Mutex::new(None)),
                    last: Mutex::new(None),
                })
            },
        )
    }

    fn lease(
        self: &Arc<Self>,
        same: impl Fn(&Variant) -> bool,
        make: impl FnOnce() -> Result<Variant>,
    ) -> Result<Lease> {
        let mut list = self.list.lock().unwrap();
        if let Some((variant, users)) = list.iter_mut().find(|(v, _)| same(v)) {
            *users += 1;
            return Ok(Lease {
                variants: self.clone(),
                variant: variant.clone(),
            });
        }
        if list.len() >= self.max {
            bail!(Busy);
        }
        let variant = Arc::new(make()?);
        list.push((variant.clone(), 1));
        Ok(Lease {
            variants: self.clone(),
            variant,
        })
    }
}

impl std::fmt::Display for Busy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Every video variant slot is in use")
    }
}
impl std::error::Error for Busy {}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut list = self.variants.list.lock().unwrap();
        let Some(i) = list.iter().position(|(v, _)| Arc::ptr_eq(v, &self.variant)) else {
            return;
        };
        list[i].1 -= 1;
        if list[i].1 == 0 {
            let (variant, _) = list.remove(i);
            // Stopping an encoder joins its thread; keep that off whatever async task let go.
            std::thread::spawn(move || drop(variant));
        }
    }
}

/// The render size that covers the output and every variant: the output's shape, scaled up
/// until each variant can be cut from it without upscaling (capped at what the renderer draws).
pub(crate) fn render_size(
    width: usize,
    height: usize,
    variants: &[Arc<Variant>],
) -> (usize, usize) {
    let scale = variants
        .iter()
        .map(|v| (v.width as f64 / width as f64).max(v.height as f64 / height as f64))
        .fold(1f64, f64::max)
        .min(4096. / width as f64)
        .min(2160. / height as f64)
        .max(1.);
    let even = |n: f64| (n.round() as usize / 2 * 2).max(32);
    (even(width as f64 * scale), even(height as f64 * scale))
}

/// `rgb` (sw×sh) cut to the shape of w×h about its centre and averaged down to w×h. A target
/// larger than the source repeats pixels; the render size makes that rare.
pub(crate) fn fit(rgb: &[u8], sw: usize, sh: usize, w: usize, h: usize) -> Vec<u8> {
    use rayon::prelude::*;
    if (sw, sh) == (w, h) {
        return rgb.to_vec();
    }
    // The crop, in source pixels: the whole width or the whole height.
    let (cw, ch) = if sw * h > w * sh {
        (sh as f64 * w as f64 / h as f64, sh as f64)
    } else {
        (sw as f64, sw as f64 * h as f64 / w as f64)
    };
    let (x0, y0) = ((sw as f64 - cw) / 2., (sh as f64 - ch) / 2.);
    let span = |i: usize, n: usize, start: f64, len: f64, max: usize| {
        let a = (start + i as f64 * len / n as f64).floor() as usize;
        let b = ((start + (i + 1) as f64 * len / n as f64).floor() as usize).max(a + 1);
        (a.min(max - 1), b.min(max))
    };
    let columns: Vec<(usize, usize)> = (0..w).map(|x| span(x, w, x0, cw, sw)).collect();
    let mut out = vec![0u8; w * h * 3];
    out.par_chunks_mut(w * 3).enumerate().for_each(|(y, row)| {
        let (ya, yb) = span(y, h, y0, ch, sh);
        for (x, &(xa, xb)) in columns.iter().enumerate() {
            let mut sum = [0u32; 3];
            for sy in ya..yb {
                let line = &rgb[(sy * sw + xa) * 3..(sy * sw + xb) * 3];
                for p in line.as_chunks::<3>().0 {
                    sum[0] += p[0] as u32;
                    sum[1] += p[1] as u32;
                    sum[2] += p[2] as u32;
                }
            }
            let n = ((yb - ya) * (xb - xa)) as u32;
            for c in 0..3 {
                row[x * 3 + c] = ((sum[c] + n / 2) / n) as u8;
            }
        }
    });
    out
}
