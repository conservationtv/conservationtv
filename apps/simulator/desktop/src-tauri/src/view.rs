//! What the window shows, as one value it asks for whenever the app says it `changed` (src/view.ts).

use axis_simulator::IrCutFilter;
use axis_simulator::splat::Up;
use serde::Serialize;
use std::path::{Path, PathBuf};

use crate::app::{App, Sim, Status};
use crate::scans::{Info, Made, Placed};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub share: bool,
    /// The rendering quality of every camera that hasn't one of its own.
    pub quality: axis_simulator::Quality,
    /// The address the URLs show.
    pub address: String,
    pub notice: Option<String>,
    pub cameras: Vec<CameraView>,
    pub scans: Vec<ScanView>,
    /// The scan open to place cameras in.
    pub scan: Option<SessionView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraView {
    pub id: u64,
    pub title: String,
    /// The bundle folder, with the home folder as `~`.
    pub folder: String,
    pub status: &'static str,
    pub error: Option<String>,
    /// Where the window loads the camera's picture: its own snapshot URL, on loopback.
    pub snapshot: String,
    pub urls: Urls,
    pub model: Summary,
    pub video: VideoView,
    pub audio: Option<String>,
    pub daynight: DayNightView,
    pub highlights: bool,
    /// What discovery announces, while sharing.
    pub discovery: Option<String>,
    /// The scan the camera was made in.
    pub scan: Option<ScanRef>,
}

#[derive(Serialize)]
pub struct Urls {
    pub rtsp: String,
    pub mjpeg: String,
    pub snapshot: String,
    pub ptz: String,
}

#[derive(Serialize)]
pub struct Summary {
    pub name: String,
    pub about: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoView {
    pub width: usize,
    pub height: usize,
    pub fps: u32,
    pub threads: usize,
    /// The camera's own rendering quality; none follows the app's.
    pub quality: Option<axis_simulator::Quality>,
    pub profiles: Vec<axis_simulator::StreamProfile>,
    pub output: String,
    pub about: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DayNightView {
    pub light: f32,
    pub ir_cut_filter: &'static str,
    pub ir_light: bool,
    pub day: bool,
    pub mode: &'static str,
}

#[derive(Serialize)]
pub struct ScanRef {
    pub dir: PathBuf,
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanView {
    pub dir: PathBuf,
    pub name: String,
    pub cameras: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub dir: PathBuf,
    pub name: String,
    /// The app's copy of the scan, which the window draws, once it is there.
    pub file: Option<PathBuf>,
    /// Which way up the file is, as chosen, and as the file's type takes it when the choice is Auto.
    pub up: Up,
    pub axes: Up,
    pub info: Option<Info>,
    pub error: Option<String>,
    /// Cube faces done, while a camera is being made.
    pub baking: Option<usize>,
    pub made: Option<Made>,
    pub cameras: Vec<Placed>,
    pub next_camera_name: String,
}

/// What a running camera's renderer is doing, for the video editor.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderStats {
    /// The GPU's name and API, or the CPU.
    pub renderer: String,
    /// The quality in force, which Auto moves between Balanced and High.
    pub quality: axis_simulator::Quality,
    pub width: usize,
    pub height: usize,
    /// The last freshly drawn frame, and the time a frame has, in milliseconds.
    pub frame_ms: f64,
    pub budget_ms: f64,
    /// The forward face's width in pixels: wider when detailed assets are loaded.
    pub detail_width: u32,
}

impl From<axis_simulator::Stats> for RenderStats {
    fn from(stats: axis_simulator::Stats) -> Self {
        Self {
            renderer: stats.renderer,
            quality: stats.quality,
            width: stats.render_width,
            height: stats.render_height,
            frame_ms: stats.active_render_ms,
            budget_ms: stats.frame_budget_ms,
            detail_width: stats.detail_width,
        }
    }
}

pub fn view(app: &App) -> View {
    let address = app.address();
    View {
        share: app.share,
        quality: app.quality,
        address: address.clone(),
        notice: app.notice.clone(),
        cameras: app
            .sims
            .iter()
            .map(|sim| camera(app, sim, &address))
            .collect(),
        scans: app
            .scans
            .iter()
            .map(|scan| ScanView {
                dir: scan.dir.clone(),
                name: scan.name.clone(),
                cameras: app.scan_cameras(&scan.dir).count(),
            })
            .collect(),
        scan: session(app),
    }
}

fn camera(app: &App, sim: &Sim, address: &str) -> CameraView {
    let (name, about) = crate::editor::summary(app, sim);
    let d = sim.daynight();
    let v = &sim.video;
    let profiles = v.profiles();
    let mut output = format!("{}×{} · {} fps", v.width, v.height, v.fps);
    if v.threads != crate::library::DEFAULT_THREADS {
        output.push_str(&format!(" · {} render threads", v.threads));
    }
    let names: Vec<&str> = profiles.iter().map(|p| p.name.as_str()).collect();
    let (status, error) = match &sim.status {
        Status::Disabled => ("disabled", None),
        Status::Loading => ("loading", None),
        Status::Running => ("running", None),
        Status::Failed(e) => ("failed", Some(e.clone())),
    };
    CameraView {
        id: sim.id,
        title: sim.title.clone(),
        folder: tilde(&sim.folder),
        status,
        error,
        snapshot: sim.http("127.0.0.1", "/axis-cgi/jpg/image.cgi"),
        urls: Urls {
            rtsp: sim.rtsp(address),
            mjpeg: sim.http(address, "/axis-cgi/mjpg/video.cgi"),
            snapshot: sim.http(address, "/axis-cgi/jpg/image.cgi"),
            ptz: sim.http(address, "/axis-cgi/com/ptz.cgi"),
        },
        model: Summary { name, about },
        video: VideoView {
            width: v.width,
            height: v.height,
            fps: v.fps,
            threads: v.threads,
            quality: v.quality,
            about: format!(
                "{} quality{} · profiles {}",
                v.quality.unwrap_or(app.quality).label(),
                if v.quality.is_none() { "" } else { ", its own" },
                names.join(", ")
            ),
            profiles,
            output,
        },
        audio: sim.audio.as_ref().map(|p| {
            p.file_name()
                .unwrap_or(p.as_os_str())
                .to_string_lossy()
                .into_owned()
        }),
        daynight: DayNightView {
            light: d.light,
            ir_cut_filter: match d.ir_cut_filter {
                IrCutFilter::Auto => "auto",
                IrCutFilter::On => "on",
                IrCutFilter::Off => "off",
            },
            ir_light: d.ir_light.enabled,
            day: d.day,
            mode: match (d.day, d.ir_lit()) {
                (true, _) => "Day mode · colour",
                (false, true) => "Night mode · IR lit",
                (false, false) => "Night mode · no IR",
            },
        },
        highlights: sim.depth_of_field.highlights,
        discovery: (app.share && sim.status != Status::Disabled).then(|| {
            format!(
                "AXIS {} - {}",
                app.resolved(sim).product,
                sim.identity().serial()
            )
        }),
        scan: app.scan_of(sim).map(|scan| ScanRef {
            dir: scan.dir.clone(),
            name: scan.name.clone(),
        }),
    }
}

fn session(app: &App) -> Option<SessionView> {
    let session = app.scan.as_ref()?;
    let scan = app.scans.iter().find(|scan| scan.dir == session.dir)?;
    let ply = scan
        .file
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("ply"));
    let axes = match scan.up {
        Up::Auto if ply => Up::YDown,
        Up::Auto => Up::YUp,
        up => up,
    };
    Some(SessionView {
        dir: session.dir.clone(),
        name: scan.name.clone(),
        file: session.file_ready.then(|| scan.file.clone()),
        up: scan.up,
        axes,
        info: session.info,
        error: session.error.clone(),
        baking: session.baking.as_ref().map(|baking| baking.faces),
        made: session.made.clone(),
        cameras: app
            .scan_cameras(&session.dir)
            .filter_map(|sim| app.placed(sim))
            .collect(),
        next_camera_name: app.next_camera_name(&session.dir),
    })
}

/// A path with the home folder shown as `~`.
fn tilde(path: &Path) -> String {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    match home.and_then(|h| path.strip_prefix(h).ok().map(Path::to_path_buf)) {
        Some(rest) => format!("~{}{}", std::path::MAIN_SEPARATOR, rest.display()),
        None => path.display().to_string(),
    }
}
