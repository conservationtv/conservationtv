//! The app's state: the cameras it hosts, the camera models, the kept scans and the one open to place cameras in. The
//! window asks for it as a view (view.rs) and changes it through commands (main.rs).

use axis_simulator::{CameraModel, Controls, DayNight, DepthOfField, IrCutFilter, camera::Optics};
use serde::Deserialize;
use serde_json::Value;
use std::path::{Path, PathBuf};

use crate::host::{self, Event, Host};
use crate::library::{self, Paths, Video};
use crate::models::{self, Models};
use crate::scans::{Scan, Session};

/// The first ports tried for a new camera: the CLI's HTTP default, and an RTSP range clear of 8554, which MediaMTX and
/// camera agents default to.
const FIRST_HTTP: u16 = 8080;
const FIRST_RTSP: u16 = 18554;

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    /// Switched off: nothing listens on its ports, and its settings are kept.
    Disabled,
    Loading,
    Running,
    Failed(String),
}

pub struct Sim {
    pub id: u64,
    pub title: String,
    pub folder: PathBuf,
    pub http_port: u16,
    pub rtsp_port: u16,
    pub status: Status,
    /// Counts the camera's starts and stops, so an event from an earlier start can't touch it.
    generation: u64,
    /// The camera model's id, and this camera's own changes to it.
    pub model_id: String,
    pub overrides: Value,
    /// The scene's lens, which a model without its own lens uses.
    pub scene_optics: Optics,
    /// Output size, rate and stream profiles; a change restarts the camera.
    pub video: Video,
    /// The light level, IR cut filter and IR illuminator, as last set here or read back from the running camera
    /// (clients change them too, over VAPIX).
    pub daynight: DayNight,
    /// The AAC file the camera loops as its RTSP audio; a change restarts the camera.
    pub audio: Option<PathBuf>,
    /// The depth-of-field improvements its settled frames get; changes reach the running camera at once.
    pub depth_of_field: DepthOfField,
    /// Changes the running camera; `None` until it has loaded.
    controls: Option<Controls>,
}

impl Sim {
    pub fn http(&self, host: &str, path: &str) -> String {
        format!("http://{host}:{}{path}", self.http_port)
    }
    pub fn rtsp(&self, host: &str) -> String {
        format!("rtsp://{host}:{}/axis-media/media.amp", self.rtsp_port)
    }
    /// The day/night state now: the running camera's, else what it will start with.
    pub fn daynight(&self) -> DayNight {
        self.controls
            .as_ref()
            .map_or(self.daynight, Controls::daynight)
    }
    /// The MAC and serial number discovery reports: the simulator derives them from the folder.
    pub fn identity(&self) -> axis_simulator::Identity {
        axis_simulator::Identity::from_seed(&self.folder.to_string_lossy())
    }
}

/// A camera's video as the window's editor sends it.
#[derive(Deserialize)]
pub struct VideoInput {
    pub width: usize,
    pub height: usize,
    pub fps: u32,
    pub threads: usize,
    /// The camera's own rendering quality; none follows the app's.
    #[serde(default)]
    pub quality: Option<axis_simulator::Quality>,
    pub profiles: Vec<axis_simulator::StreamProfile>,
}

pub struct App {
    pub sims: Vec<Sim>,
    pub notice: Option<String>,
    /// Listen on every interface and advertise each camera (Bonjour, UPnP, WS-Discovery).
    pub share: bool,
    /// The rendering quality of every camera that hasn't one of its own.
    pub quality: axis_simulator::Quality,
    pub models: Models,
    /// The splat scans cameras can be made in, and the one open to place them.
    pub scans: Vec<Scan>,
    pub scan: Option<Session>,
    pub paths: Paths,
    pub(crate) reporter: crate::scans::Reporter,
    host: Host,
    next_id: u64,
}

impl App {
    /// The app as it was left, and the cameras to start once it is in place (`restore`).
    pub fn new(
        paths: Paths,
        notify: host::Notify,
        reporter: crate::scans::Reporter,
    ) -> (Self, Vec<library::Entry>) {
        let saved = library::load(&paths);
        let app = App {
            sims: Vec::new(),
            notice: None,
            share: saved.share,
            quality: saved.quality,
            models: Models::load(Some(paths.models())),
            scans: saved
                .scans
                .into_iter()
                .filter(|scan| scan.file.is_file())
                .collect(),
            scan: None,
            paths,
            reporter,
            host: Host::new(notify),
            next_id: 0,
        };
        (app, saved.cameras)
    }

    /// Starts the remembered cameras whose bundles are still there.
    pub fn restore(&mut self, entries: Vec<library::Entry>) {
        for entry in entries {
            if entry.folder.join("scene.json").is_file() {
                self.add(
                    entry.folder,
                    Some((entry.http_port, entry.rtsp_port)),
                    entry.model,
                    entry.overrides,
                    entry.video,
                    entry.daynight,
                    entry.audio,
                    entry.depth_of_field,
                    entry.disabled,
                );
            }
        }
    }

    pub fn sim(&self, id: u64) -> Result<&Sim, String> {
        self.sims
            .iter()
            .find(|s| s.id == id)
            .ok_or_else(|| "That camera has gone".to_owned())
    }

    /// Adds every bundle found in `folder`, skipping ones already in the list.
    pub fn import(&mut self, folder: &Path) {
        match library::bundles(folder) {
            Ok(bundles) => {
                let fresh: Vec<PathBuf> = bundles.into_iter().filter(|b| !self.has(b)).collect();
                self.notice = fresh
                    .is_empty()
                    .then(|| format!("Already added: {}", folder.display()));
                for bundle in fresh {
                    self.add_new(bundle, Value::Object(Default::default()));
                }
                self.save();
            }
            Err(e) => self.notice = Some(e),
        }
    }

    pub fn remove(&mut self, id: u64) {
        self.host.stop(id);
        let folder = self
            .sims
            .iter()
            .find(|s| s.id == id)
            .map(|s| s.folder.clone());
        self.sims.retain(|s| s.id != id);
        if let Some(folder) = folder {
            self.forget_bundle(&folder);
        }
        self.save();
    }

    /// The address the URLs show: this machine's LAN address while sharing, else loopback.
    pub fn address(&self) -> String {
        if !self.share {
            return "127.0.0.1".into();
        }
        let addrs = axis_simulator::discovery_addresses(std::net::Ipv4Addr::UNSPECIFIED.into());
        // Prefer a private LAN address over VPN and other ranges.
        let private = addrs.iter().find(|a| a.is_private());
        private
            .or(addrs.first())
            .map_or("127.0.0.1".into(), |a| a.to_string())
    }

    /// Switches sharing and restarts every camera on its new address.
    pub fn set_share(&mut self, share: bool) {
        if self.share == share {
            return;
        }
        self.share = share;
        let ids: Vec<u64> = self.sims.iter().map(|s| s.id).collect();
        for id in ids {
            self.restart(id);
        }
        self.save();
    }

    /// Sets the rendering quality cameras follow, and restarts those following it.
    pub fn set_quality(&mut self, quality: axis_simulator::Quality) {
        if self.quality == quality {
            return;
        }
        self.quality = quality;
        let ids: Vec<u64> = self
            .sims
            .iter()
            .filter(|s| s.video.quality.is_none())
            .map(|s| s.id)
            .collect();
        for id in ids {
            self.restart(id);
        }
        self.save();
    }

    /// What a running camera's renderer is doing, once it has drawn a frame.
    pub fn render_stats(&self, id: u64) -> Option<axis_simulator::Stats> {
        let sim = self.sims.iter().find(|s| s.id == id)?;
        let stats = sim.controls.as_ref()?.stats();
        (stats.render_width > 0).then_some(stats)
    }

    /// Switches a camera off, keeping its settings and ports, or back on.
    pub fn set_enabled(&mut self, id: u64, enabled: bool) {
        let Some(sim) = self.sims.iter_mut().find(|s| s.id == id) else {
            return;
        };
        if enabled == (sim.status != Status::Disabled) {
            return;
        }
        if enabled {
            sim.status = Status::Loading;
            self.restart(id);
        } else {
            sim.generation += 1;
            sim.daynight = sim.daynight();
            sim.controls = None;
            sim.status = Status::Disabled;
            self.host.stop(id);
        }
        self.save();
    }

    /// Stops a camera and starts it again with its current settings, keeping its day/night state. A disabled camera
    /// stays off, and starts with those settings when it is enabled.
    pub fn restart(&mut self, id: u64) {
        let Some(sim) = self.sims.iter_mut().find(|s| s.id == id) else {
            return;
        };
        if sim.status == Status::Disabled {
            return;
        }
        sim.generation += 1;
        sim.daynight = sim.daynight();
        sim.status = Status::Loading;
        sim.controls = None;
        self.host.stop(id);
        if let Some(camera) = self
            .sims
            .iter()
            .find(|s| s.id == id)
            .map(|s| self.camera(s))
        {
            self.host.start(camera);
        }
    }

    /// What the host needs to start `sim`.
    fn camera(&self, sim: &Sim) -> host::Camera {
        host::Camera {
            id: sim.id,
            generation: sim.generation,
            folder: sim.folder.clone(),
            http: sim.http_port,
            rtsp: sim.rtsp_port,
            model: self.resolved(sim),
            share: self.share,
            video: sim.video.clone(),
            quality: sim.video.quality.unwrap_or(self.quality),
            daynight: sim.daynight,
            audio: sim.audio.clone(),
            depth_of_field: sim.depth_of_field,
        }
    }

    /// Sets or clears the AAC file a camera loops as its audio, and restarts it to pick that up.
    pub fn set_audio(&mut self, id: u64, audio: Option<PathBuf>) {
        let Some(sim) = self.sims.iter_mut().find(|s| s.id == id) else {
            return;
        };
        if sim.audio == audio {
            return;
        }
        sim.audio = audio;
        self.restart(id);
        self.save();
    }

    /// Changes a camera's day/night state (running or not) and remembers it.
    pub fn set_daynight(&mut self, id: u64, change: impl FnOnce(&mut DayNight)) {
        let Some(sim) = self.sims.iter_mut().find(|s| s.id == id) else {
            return;
        };
        let mut next = sim.daynight();
        change(&mut next);
        next.update();
        sim.daynight = next;
        if let Some(controls) = &sim.controls {
            let applied = controls
                .set_light(next.light)
                .and_then(|_| controls.set_ir_light(next.ir_light));
            controls.set_ir_cut_filter(next.ir_cut_filter);
            if let Err(error) = applied {
                tracing::warn!(camera = %sim.title, error = %format!("{error:#}"), "Day/night can't be changed");
            }
        }
        self.save();
    }

    pub fn set_light(&mut self, id: u64, light: f32) {
        self.set_daynight(id, |d| d.light = light);
    }
    pub fn set_ir_cut_filter(&mut self, id: u64, filter: IrCutFilter) {
        self.set_daynight(id, |d| d.ir_cut_filter = filter);
    }
    pub fn set_ir_light(&mut self, id: u64, on: bool) {
        self.set_daynight(id, |d| d.ir_light.enabled = on);
    }

    /// Switches the highlight boost: near-white light opening into bright discs in the blur. Real photographs have far
    /// more near-white than rendered scenes, and can wash out with it.
    pub fn set_highlights(&mut self, id: u64, on: bool) {
        let Some(sim) = self.sims.iter_mut().find(|s| s.id == id) else {
            return;
        };
        sim.depth_of_field.highlights = on;
        if let Some(controls) = &sim.controls {
            controls.set_depth_of_field(sim.depth_of_field);
        }
        self.save();
    }

    /// Saves a camera's video: new profiles reach the running camera at once; a new size, rate or quality restarts it.
    /// Profiles matching the defaults are kept as "the defaults", so they keep following the output.
    pub fn save_video(&mut self, id: u64, input: VideoInput) -> Result<(), String> {
        let VideoInput {
            width,
            height,
            fps,
            threads,
            quality,
            profiles,
        } = input;
        if !((32..=4096).contains(&width)
            && (32..=2160).contains(&height)
            && width % 2 == 0
            && height % 2 == 0)
        {
            return Err("Use an even size within 32–4096 × 32–2160".into());
        }
        if !(1..=120).contains(&fps) {
            return Err("Frame rate must be 1–120".into());
        }
        if !(1..=64).contains(&threads) {
            return Err("Render threads must be 1–64".into());
        }
        let profiles: Vec<_> = profiles
            .into_iter()
            .map(|p| {
                axis_simulator::StreamProfile::new(
                    p.name.trim(),
                    &p.description,
                    p.parameters.trim(),
                )
            })
            .collect();
        axis_simulator::validate_profiles(&profiles).map_err(|e| format!("{e:#}"))?;
        let defaults = axis_simulator::StreamProfile::defaults(width, height, fps);
        let video = Video {
            width,
            height,
            fps,
            profiles: (profiles != defaults).then_some(profiles),
            threads,
            quality,
        };
        let global = self.quality;
        let Some(sim) = self.sims.iter_mut().find(|s| s.id == id) else {
            return Err("That camera has gone".into());
        };
        let restart = (
            sim.video.width,
            sim.video.height,
            sim.video.fps,
            sim.video.threads,
            sim.video.quality.unwrap_or(global),
        ) != (
            video.width,
            video.height,
            video.fps,
            video.threads,
            video.quality.unwrap_or(global),
        );
        sim.video = video;
        if restart {
            self.restart(id);
        } else if let Some(controls) = &sim.controls
            && let Err(error) = controls.set_profiles(sim.video.profiles())
        {
            tracing::warn!(camera = %sim.title, error = %format!("{error:#}"), "The stream profiles can't be applied");
        }
        self.save();
        Ok(())
    }

    fn has(&self, folder: &Path) -> bool {
        let canonical = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        let folder = canonical(folder);
        self.sims.iter().any(|s| canonical(&s.folder) == folder)
    }

    /// The model a camera runs: its model with its overrides (the bare model if they no longer fit).
    pub fn resolved(&self, sim: &Sim) -> CameraModel {
        let model = self.models.model(&sim.model_id);
        model.with_overrides(&sim.overrides).unwrap_or(model)
    }

    /// Sends a camera its current model, if it's running.
    pub(crate) fn push_model(&self, id: u64) {
        if let Some(sim) = self.sims.iter().find(|s| s.id == id)
            && let Some(controls) = &sim.controls
            && let Err(error) = controls.set_model(self.resolved(sim))
        {
            tracing::warn!(camera = %sim.title, error = %format!("{error:#}"), "The camera model can't be applied");
        }
    }

    /// Adds a new bundle on the default model, with `overrides`.
    pub(crate) fn add_new(&mut self, folder: PathBuf, overrides: Value) {
        self.add(
            folder,
            None,
            models::DEFAULT_ID.into(),
            overrides,
            Default::default(),
            Default::default(),
            None,
            Default::default(),
            false,
        );
    }

    /// Adds one bundle on remembered ports, else the first free ones after the other cameras'.
    #[allow(clippy::too_many_arguments)]
    fn add(
        &mut self,
        folder: PathBuf,
        ports: Option<(u16, u16)>,
        model_id: String,
        overrides: Value,
        video: Video,
        daynight: DayNight,
        audio: Option<PathBuf>,
        depth_of_field: DepthOfField,
        disabled: bool,
    ) {
        let taken: Vec<u16> = self
            .sims
            .iter()
            .flat_map(|s| [s.http_port, s.rtsp_port])
            .collect();
        let (http_port, rtsp_port) = ports.unwrap_or_else(|| {
            let next = |first: u16, of: fn(&Sim) -> u16| {
                self.sims
                    .iter()
                    .map(|s| of(s) + 1)
                    .max()
                    .unwrap_or(first)
                    .max(first)
            };
            let http = next(FIRST_HTTP, |s| s.http_port);
            let rtsp = next(FIRST_RTSP, |s| s.rtsp_port);
            (
                host::free_port(http, &taken).unwrap_or(http),
                host::free_port(rtsp, &taken).unwrap_or(rtsp),
            )
        });
        let id = self.next_id;
        self.next_id += 1;
        let title = library::title(&folder).unwrap_or_else(|| {
            folder
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
        let scene_optics = library::scene_optics(&folder);
        let model_id = if self.models.get(&model_id).is_some() {
            model_id
        } else {
            models::DEFAULT_ID.into()
        };
        let sim = Sim {
            id,
            title,
            folder,
            http_port,
            rtsp_port,
            status: if disabled {
                Status::Disabled
            } else {
                Status::Loading
            },
            generation: 0,
            model_id,
            overrides,
            scene_optics,
            video,
            daynight,
            audio,
            depth_of_field,
            controls: None,
        };
        if !disabled {
            let camera = self.camera(&sim);
            self.host.start(camera);
        }
        self.sims.push(sim);
    }

    /// Writes the library: sharing, every camera, and every scan but one still loading for the first time.
    pub fn save(&self) {
        let fresh = self
            .scan
            .as_ref()
            .filter(|session| session.fresh)
            .map(|session| &session.dir);
        let saved = library::Saved {
            share: self.share,
            quality: self.quality,
            cameras: self
                .sims
                .iter()
                .map(|s| library::Entry {
                    folder: s.folder.clone(),
                    http_port: s.http_port,
                    rtsp_port: s.rtsp_port,
                    model: s.model_id.clone(),
                    overrides: s.overrides.clone(),
                    video: s.video.clone(),
                    daynight: s.daynight(),
                    audio: s.audio.clone(),
                    depth_of_field: s.depth_of_field,
                    disabled: s.status == Status::Disabled,
                })
                .collect(),
            scans: self
                .scans
                .iter()
                .filter(|scan| Some(&scan.dir) != fresh)
                .cloned()
                .collect(),
        };
        library::save(&self.paths, &saved);
    }

    /// A camera started or failed.
    pub fn apply(&mut self, event: Event) {
        let (id, generation, status, controls) = match event {
            Event::Running(id, generation, controls) => {
                (id, generation, Status::Running, Some(controls))
            }
            Event::Failed(id, generation, e) => (id, generation, Status::Failed(e), None),
        };
        let Some(sim) = self.sims.iter_mut().find(|s| s.id == id) else {
            return;
        };
        // From a start the camera has since been stopped or restarted out of.
        if sim.status == Status::Disabled || sim.generation != generation {
            return;
        }
        sim.status = status;
        sim.controls = controls;
        // A model edited while the camera loaded reaches it now, as do its day/night state and profiles (the camera
        // started with them, but they may have changed since).
        self.push_model(id);
        if let Some(sim) = self.sims.iter().find(|s| s.id == id)
            && let Some(controls) = &sim.controls
        {
            let d = sim.daynight;
            let applied = controls
                .set_light(d.light)
                .and_then(|_| controls.set_ir_light(d.ir_light))
                .and_then(|_| controls.set_profiles(sim.video.profiles()));
            controls.set_ir_cut_filter(d.ir_cut_filter);
            controls.set_depth_of_field(sim.depth_of_field);
            if let Err(error) = applied {
                tracing::warn!(camera = %sim.title, error = %format!("{error:#}"), "Settings can't be applied");
            }
        }
    }

    /// Stops every camera, before quitting.
    pub fn shutdown(&mut self) {
        self.host.shutdown();
    }
}
