use crate::{
    Scene, Shared, Stats,
    camera::Camera,
    daynight, server, stream,
    video::{self, Sink, StreamProfile, Video},
};
use anyhow::{Context, Result, ensure};
use std::{
    future::Future,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

/// Per-instance settings. No global thread pool or process signal handlers are installed.
#[derive(Clone, Debug)]
pub struct SimulatorConfig {
    pub assets: PathBuf,
    pub width: usize,
    pub height: usize,
    pub fps: u32,
    pub listen: String,
    /// Publish H.264 with FFmpeg to an external RTSP server at this URL.
    pub rtsp: Option<String>,
    /// Serve RTSP from this process at this address, as a camera does, at `/axis-media/media.amp`.
    pub rtsp_listen: Option<String>,
    pub ffmpeg: String,
    pub focus: bool,
    pub antialiasing: bool,
    pub threads: usize,
    /// What draws moving frames: the GPU when there's one (`Auto`), or the CPU's `threads`.
    pub renderer: crate::Renderer,
    pub quality: crate::Quality,
    /// The largest internal render scale during PTZ/manual focus motion; output size stays
    /// unchanged. A camera that can't keep its frame rate moves at less, down to half.
    pub motion_scale: f32,
    pub encoder_preset: String,
    /// The output stream's H.264 bitrate in bits per second; `None` gives a real Axis camera's
    /// budget for the output size (1 Mbit/s below 720p, 3 Mbit/s from 720p).
    pub bitrate: Option<u32>,
    /// The camera hardware. The default model keeps the scene's lens.
    pub model: crate::CameraModel,
    /// Advertise on the network as an Axis camera does: Bonjour, UPnP and WS-Discovery. Needs a
    /// listener other machines can reach (not loopback).
    pub discovery: bool,
    /// The MAC (and so serial number) the camera reports; `None` derives one from `assets`.
    pub mac: Option<[u8; 6]>,
    /// The stream profiles clients may name (`streamprofile=`); `None` gives the defaults
    /// (`StreamProfile::defaults`: `stream`, `hq` and `lq`).
    pub profiles: Option<Vec<StreamProfile>>,
    /// How many video variants (sizes, rates or bitrates other than the output's) may run at
    /// once across RTSP and MJPEG clients. Each costs a downscale per new frame, an encoder for
    /// RTSP, and a variant larger than the output makes the renderer draw at its size. 0 serves
    /// only the output.
    pub max_variants: usize,
    /// When a client asks for a variant and no slot is free (always, with `max_variants` 0),
    /// send it the camera's output instead of refusing (RTSP 453, MJPEG 503), as an RTSP relay
    /// that ignores the query does.
    pub serve_output_when_busy: bool,
    /// The depth-of-field improvements a camera's frame gets once it settles: no pan, tilt or
    /// zoom for 250 ms and focus no longer changing. Moving frames keep the fast blur, so these
    /// cost one render per settle. `DepthOfField::ORIGINAL` keeps the fast blur throughout.
    pub depth_of_field: crate::DepthOfField,
    /// The light level, IR cut filter and IR illuminator the camera starts with (full daylight).
    pub daynight: crate::DayNight,
    /// An AAC file (ADTS, `.aac`) to loop as the camera's audio, sent as an RTSP audio track. `None` is a camera without audio, as before.
    pub audio: Option<PathBuf>,
}
impl SimulatorConfig {
    pub fn new(assets: impl Into<PathBuf>) -> Self {
        Self {
            assets: assets.into(),
            width: 1280,
            height: 720,
            fps: 30,
            listen: "127.0.0.1:8080".into(),
            rtsp: None,
            rtsp_listen: None,
            ffmpeg: "ffmpeg".into(),
            focus: true,
            antialiasing: true,
            threads: 6,
            renderer: crate::Renderer::Auto,
            quality: crate::Quality::Performance,
            motion_scale: 1.,
            encoder_preset: "veryfast".into(),
            bitrate: None,
            model: crate::CameraModel::default(),
            discovery: false,
            mac: None,
            profiles: None,
            max_variants: 3,
            serve_output_when_busy: false,
            depth_of_field: crate::DepthOfField::default(),
            daynight: Default::default(),
            audio: None,
        }
    }
    /// The profiles this camera serves: `profiles`, or the defaults for its output.
    pub fn stream_profiles(&self) -> Vec<StreamProfile> {
        self.profiles
            .clone()
            .unwrap_or_else(|| StreamProfile::defaults(self.width, self.height, self.fps))
    }
    pub fn validate(&self) -> Result<()> {
        self.model.validate()?;
        ensure!(
            (32..=4096).contains(&self.width)
                && (32..=2160).contains(&self.height)
                && self.width.is_multiple_of(2)
                && self.height.is_multiple_of(2),
            "Use even dimensions in 32..4096 x 32..2160"
        );
        ensure!(
            (1..=120).contains(&self.fps) && (1..=64).contains(&self.threads),
            "fps must be 1..120 and threads 1..64"
        );
        video::validate_profiles(&self.stream_profiles())?;
        ensure!(self.max_variants <= 16, "max_variants must be 0..16");
        ensure!(
            self.bitrate
                .is_none_or(|b| (100_000..=50_000_000).contains(&b)),
            "bitrate must be 100..50000 kbit/s"
        );
        ensure!(
            (0. ..=1.).contains(&self.daynight.light) && self.daynight.ir_light.intensity <= 100,
            "light must be 0..1 and IR intensity 0..100"
        );
        ensure!(
            self.motion_scale.is_finite() && (0.25..=1.).contains(&self.motion_scale),
            "motion scale must be 0.25..1"
        );
        ensure!(
            [
                "ultrafast",
                "superfast",
                "veryfast",
                "faster",
                "fast",
                "medium",
                "slow",
                "slower",
                "veryslow"
            ]
            .contains(&self.encoder_preset.as_str()),
            "unsupported x264 preset"
        );
        Ok(())
    }
}
/// A validated scene ready to host. Construct once, then run until your shutdown future resolves.
pub struct Simulator {
    scene: Scene,
    config: SimulatorConfig,
    pool: rayon::ThreadPool,
    shared: Arc<Shared>,
    audio: Option<Arc<crate::audio::Track>>,
}
/// The configured audio file, read and checked up front so a bad file fails the load.
fn load_audio(config: &SimulatorConfig) -> Result<Option<Arc<crate::audio::Track>>> {
    config
        .audio
        .as_deref()
        .map(|path| crate::audio::Track::load(path).map(Arc::new))
        .transpose()
}
/// Changes a simulator while it runs. Cloneable and usable from any thread.
#[derive(Clone)]
pub struct Controls {
    shared: Arc<Shared>,
}
impl Controls {
    /// A snapshot for monitoring without a network request.
    pub fn stats(&self) -> crate::Stats {
        self.shared.stats.lock().unwrap().clone()
    }

    /// The MAC and serial number the camera reports.
    pub fn identity(&self) -> crate::Identity {
        self.shared.identity
    }
    pub fn model(&self) -> crate::CameraModel {
        self.shared.camera.lock().unwrap().model.clone()
    }
    /// The scene's light, the IR cut filter and the IR illuminator.
    pub fn daynight(&self) -> crate::DayNight {
        self.shared.camera.lock().unwrap().daynight
    }
    /// The scene's light level, 0 (dark) to 1 (full daylight); `auto` follows it.
    pub fn set_light(&self, light: f32) -> Result<()> {
        self.shared.camera.lock().unwrap().daynight.set_light(light)
    }
    pub fn set_ir_cut_filter(&self, filter: crate::IrCutFilter) {
        self.shared
            .camera
            .lock()
            .unwrap()
            .daynight
            .set_ir_cut_filter(filter);
    }
    pub fn set_ir_light(&self, light: crate::IrLight) -> Result<()> {
        ensure!(light.intensity <= 100, "intensity must be 0..100");
        let mut camera = self.shared.camera.lock().unwrap();
        camera.daynight.ir_light = light;
        Ok(())
    }
    pub fn profiles(&self) -> Vec<StreamProfile> {
        self.shared.profiles.lock().unwrap().clone()
    }
    /// Replaces the stream profiles; clients already streaming keep what they have.
    pub fn set_profiles(&self, profiles: Vec<StreamProfile>) -> Result<()> {
        video::validate_profiles(&profiles)?;
        *self.shared.profiles.lock().unwrap() = profiles;
        Ok(())
    }
    /// The depth-of-field improvements settled frames get.
    pub fn depth_of_field(&self) -> crate::DepthOfField {
        *self.shared.depth_of_field.lock().unwrap()
    }
    /// Changes the depth-of-field improvements; a settled camera re-renders with them.
    pub fn set_depth_of_field(&self, dof: crate::DepthOfField) {
        *self.shared.depth_of_field.lock().unwrap() = dof;
    }
    /// Swaps the camera hardware at once: lens, speeds, limits, home and PTZ.
    pub fn set_model(&self, model: crate::CameraModel) -> Result<()> {
        model.validate()?;
        self.shared
            .camera
            .lock()
            .unwrap()
            .set_model(model, self.shared.scene_optics);
        Ok(())
    }
}
impl Simulator {
    pub fn load(config: SimulatorConfig) -> Result<Self> {
        config.validate()?;
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(config.threads)
            .build()?;
        let scene =
            pool.install(|| Scene::load_for(&config.assets, config.quality, config.renderer))?;
        let audio = load_audio(&config)?;
        Self::assemble(scene, config, pool, audio)
    }
    pub fn new(scene: Scene, config: SimulatorConfig) -> Result<Self> {
        config.validate()?;
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(config.threads)
            .build()?;
        let audio = load_audio(&config)?;
        Self::assemble(scene, config, pool, audio)
    }
    fn assemble(
        mut scene: Scene,
        config: SimulatorConfig,
        pool: rayon::ThreadPool,
        audio: Option<Arc<crate::audio::Track>>,
    ) -> Result<Self> {
        scene.configure_quality(config.quality);
        let chosen = pool.install(|| {
            scene.use_renderer(
                config.renderer,
                config.width,
                config.height,
                config.focus,
                config.antialiasing,
            )
        })?;
        eprintln!("Renderer: {chosen}");
        let scene_optics = scene.manifest().optics;
        let mut camera = Camera::new(config.model.clone(), scene_optics);
        camera.daynight = config.daynight;
        camera.daynight.update();
        let shared = Arc::new(Shared {
            day: tokio::sync::watch::Sender::new(camera.daynight.day),
            camera: Mutex::new(camera),
            scene_optics,
            moving: tokio::sync::watch::Sender::new(false),
            events: Default::default(),
            identity: match config.mac {
                Some(mac) => crate::Identity { mac },
                None => crate::Identity::from_seed(&config.assets.to_string_lossy()),
            },
            http_port: Default::default(),
            rtsp_port: Default::default(),
            latest: Mutex::new(None),
            stats: Mutex::new(Stats::default()),
            width: config.width,
            height: config.height,
            output: Video::output(config.width, config.height, config.fps, config.bitrate),
            profiles: Mutex::new(config.stream_profiles()),
            variants: video::Variants::new(config.max_variants),
            serve_output_when_busy: config.serve_output_when_busy,
            depth_of_field: Mutex::new(config.depth_of_field),
        });
        Ok(Self {
            scene,
            config,
            pool,
            shared,
            audio,
        })
    }
    /// A handle for changing this simulator while it runs (its camera model, for one).
    pub fn controls(&self) -> Controls {
        Controls {
            shared: self.shared.clone(),
        }
    }
    pub async fn run(self, shutdown: impl Future<Output = ()> + Send + 'static) -> Result<()> {
        let listener = tokio::net::TcpListener::bind(&self.config.listen)
            .await
            .context("Bind simulator HTTP listener")?;
        self.serve(listener, shutdown).await
    }
    /// Supply an existing listener, including one bound to port zero by an embedding application.
    /// `rtsp_listen`, when set, is bound here.
    pub async fn serve(
        self,
        listener: tokio::net::TcpListener,
        shutdown: impl Future<Output = ()> + Send + 'static,
    ) -> Result<()> {
        let rtsp = match &self.config.rtsp_listen {
            Some(addr) => Some(
                tokio::net::TcpListener::bind(addr)
                    .await
                    .context("Bind simulator RTSP listener")?,
            ),
            None => None,
        };
        self.serve_with(listener, rtsp, shutdown).await
    }
    /// As `serve`, with an RTSP listener the caller bound (or none), instead of `rtsp_listen`.
    pub async fn serve_with(
        self,
        listener: tokio::net::TcpListener,
        rtsp: Option<tokio::net::TcpListener>,
        shutdown: impl Future<Output = ()> + Send + 'static,
    ) -> Result<()> {
        let Self {
            scene,
            config: args,
            pool,
            shared,
            audio,
        } = self;
        // Shared with settled renders, which run on a thread of their own.
        let scene = Arc::new(scene);
        let pool = Arc::new(pool);
        let encoder = args
            .rtsp
            .as_ref()
            .map(|url| {
                stream::Encoder::start(
                    &args.ffmpeg,
                    url,
                    args.width,
                    args.height,
                    args.fps,
                    shared.output.bitrate,
                    &args.encoder_preset,
                    args.audio.as_deref(),
                )
            })
            .transpose()?;
        let builtin = rtsp
            .is_some()
            .then(|| crate::h264::Stream::start(shared.output))
            .transpose()?;
        let sound = match (&builtin, audio) {
            (Some(_), Some(track)) => {
                eprintln!(
                    "Audio: {}, {:.1} s at {} Hz {}, looped",
                    args.audio
                        .as_deref()
                        .unwrap_or_else(|| std::path::Path::new(""))
                        .display(),
                    track.seconds,
                    track.sample_rate,
                    if track.channels == 1 {
                        "mono"
                    } else {
                        "stereo"
                    }
                );
                Some(crate::audio::Stream::start(track)?)
            }
            _ => None,
        };
        let feed = builtin.as_ref().map(|b| b.feed.clone());
        let tx = encoder.as_ref().map(|e| e.tx.clone());
        let alive = encoder.as_ref().map(|e| e.alive.clone());
        let running = Arc::new(AtomicBool::new(true));
        let run = running.clone();
        let s = shared.clone();
        let a = args.clone();
        let renderer = std::thread::Builder::new()
            .name("axis-renderer".into())
            .spawn(move || {
                let mut last = Instant::now();
                let mut deadline = last;
                let mut cache = crate::render::RenderCache::default();
                let mut settle = Settle::new(
                    scene.clone(),
                    pool.clone(),
                    a.focus,
                    a.antialiasing,
                    *s.depth_of_field.lock().unwrap(),
                );
                // The last frame sent and its YUV, so an unchanged frame is never converted again.
                let mut sent: Option<(Arc<crate::render::Frame>, Arc<Vec<u8>>)> = None;
                // The day/night pass and the output-size frame, reused while their source is,
                // so a still camera keeps handing out the same frame whatever the light.
                let mut looked: Option<(
                    Arc<crate::render::Frame>,
                    daynight::Look,
                    Arc<crate::render::Frame>,
                )> = None;
                let mut scaled: Option<(Arc<crate::render::Frame>, Arc<crate::render::Frame>)> =
                    None;
                let mut previous: Option<crate::camera::Pose> = None;
                let mut last_motion = Instant::now() - Duration::from_secs(1);
                // When focus last changed, autofocus included: a settled frame waits for it.
                let mut last_focus = Instant::now() - Duration::from_secs(1);
                let mut motion = MotionScale::new(a.motion_scale);
                let mut quality = scene.quality();
                let mut budget = crate::quality::Budget::default();
                let mut last_render = std::sync::Weak::new();
                while run.load(Ordering::Relaxed) {
                    // Variants clients hold: the render grows to the largest, and runs at the
                    // fastest rate an encoder needs. With none this is the output, as ever.
                    let variants = s.variants.active();
                    let (bw, bh) = video::render_size(a.width, a.height, &variants);
                    let fps = variants
                        .iter()
                        .filter(|v| v.video().is_some())
                        .map(|v| v.fps)
                        .fold(a.fps, u32::max);
                    let period = Duration::from_secs_f64(1. / fps as f64);
                    let now = Instant::now();
                    let dt = (now - last).as_secs_f32();
                    last = now;
                    let cam = {
                        let mut c = s.camera.lock().unwrap();
                        if !c.paused {
                            c.tick(dt);
                        }
                        c.clone()
                    };
                    let started = Instant::now();
                    if !cam.paused
                        && (cam.velocity.iter().any(|v| *v != 0.)
                            || previous.is_some_and(|p| {
                                (p.pan - cam.actual.pan).abs() > 0.001
                                    || (p.tilt - cam.actual.tilt).abs() > 0.001
                                    || (p.zoom - cam.actual.zoom).abs() > 0.05
                                    || (!cam.autofocus && (p.focus - cam.actual.focus).abs() > 0.05)
                            }))
                    {
                        last_motion = started;
                    }
                    if previous.is_some_and(|p| (p.focus - cam.actual.focus).abs() > 0.05) {
                        last_focus = started;
                    }
                    previous = Some(cam.actual);
                    let moving = cam.is_moving();
                    s.moving
                        .send_if_modified(|m| std::mem::replace(m, moving) != moving);
                    let day = cam.daynight.day;
                    s.day.send_if_modified(|d| std::mem::replace(d, day) != day);
                    let still = last_motion.elapsed() >= Duration::from_millis(250);
                    let scale = if still { 1. } else { motion.scale() };
                    let rw = ((bw as f32 * scale) as usize / 2 * 2).max(32);
                    let rh = ((bh as f32 * scale) as usize / 2 * 2).max(32);
                    // Settled is still, not full size: at motion scale 1 a moving camera renders at
                    // full size too, and mustn't start a settled render every frame.
                    let settled = still && last_focus.elapsed() >= Duration::from_millis(300);
                    settle.dof = *s.depth_of_field.lock().unwrap();
                    if scene.quality() == crate::Quality::Performance {
                        quality = crate::Quality::Performance;
                    }
                    // A static view can afford one full-resolution pass once at rest.
                    let refine = settled
                        && scene.static_view()
                        && a.quality == crate::Quality::Auto
                        && quality == crate::Quality::Balanced;
                    let active = if refine {
                        crate::Quality::High
                    } else {
                        quality
                    };
                    cache.quality = Some(active);
                    let dof = if quality == crate::Quality::Performance {
                        settle.frame(settled, &cam, rw, rh, &mut cache)
                    } else {
                        Some(settle.dof)
                    };
                    let frame = pool.install(|| {
                        scene.render_cached(&cam, rw, rh, a.focus, a.antialiasing, dof, &mut cache)
                    });
                    let fresh = last_render.as_ptr() != Arc::as_ptr(&frame);
                    if fresh {
                        last_render = Arc::downgrade(&frame);
                    }
                    // A smaller (moving) frame goes out enlarged as YUV, and its picture is
                    // enlarged only if something reads it; with variants or a night look to make
                    // from it, it's enlarged first, as ever.
                    let lazy = (rw, rh) != (bw, bh)
                        && variants.is_empty()
                        && cam.daynight.look().is_none()
                        && (bw, bh) == (a.width, a.height);
                    let enlarge = lazy.then_some(((rw, rh), (bw, bh)));
                    let frame = if (rw, rh) != (bw, bh) && !lazy {
                        Arc::new(pool.install(|| frame.resized(rw, rh, bw, bh)))
                    } else {
                        frame
                    };
                    {
                        let mut c = s.camera.lock().unwrap();
                        c.af_distance = frame.af_distance;
                    }
                    // In full daylight there is no pass: the rendered frame goes out as it is.
                    let frame = match cam.daynight.look() {
                        None => frame,
                        Some(look) => match &looked {
                            Some((source, l, out)) if Arc::ptr_eq(source, &frame) && *l == look => {
                                out.clone()
                            }
                            _ => {
                                let out = Arc::new(pool.install(|| daynight::apply(&frame, look)));
                                looked = Some((frame, look, out.clone()));
                                out
                            }
                        },
                    };
                    // The output-size frame: snapshots, MJPEG, the pixel probe and the default stream.
                    let output = if (bw, bh) == (a.width, a.height) {
                        frame.clone()
                    } else {
                        match &scaled {
                            Some((source, out)) if Arc::ptr_eq(source, &frame) => out.clone(),
                            _ => {
                                let out = Arc::new(
                                    pool.install(|| frame.downscaled(bw, bh, a.width, a.height)),
                                );
                                scaled = Some((frame.clone(), out.clone()));
                                out
                            }
                        }
                    };
                    // Each variant gets a picture cut from this frame when it's new, at no more
                    // than the variant's own rate.
                    for v in &variants {
                        let mut last = v.last.lock().unwrap();
                        let due = last.as_ref().is_none_or(|(source, at)| {
                            !Arc::ptr_eq(source, &frame)
                                && at.elapsed().as_secs_f64() >= 0.9 / v.fps as f64
                        });
                        if !due {
                            continue;
                        }
                        let rgb =
                            pool.install(|| video::fit(&frame.rgb, bw, bh, v.width, v.height));
                        match &v.sink {
                            Sink::H264(stream) => {
                                let yuv =
                                    pool.install(|| crate::render::i420(&rgb, v.width, v.height));
                                *stream.feed.latest.lock().unwrap() = Some(Arc::new(yuv));
                            }
                            Sink::Picture(slot) => *slot.lock().unwrap() = Some(Arc::new(rgb)),
                        }
                        *last = Some((frame.clone(), Instant::now()));
                    }
                    let render_ms = started.elapsed().as_secs_f64() * 1000.;
                    let unsent = !sent
                        .as_ref()
                        .is_some_and(|(last, _)| Arc::ptr_eq(last, &output));
                    let yuv = (unsent && (tx.is_some() || feed.is_some())).then(|| {
                        // A frame drawn over the one last converted only changed in its rects. Only
                        // the rendered frame itself carries them: a scaled or day/night copy converts whole.
                        match (&output.since, &sent) {
                            (Some((previous, rects)), Some((last, last_yuv)))
                                if enlarge.is_none()
                                    && Arc::ptr_eq(&output, &frame)
                                    && Arc::as_ptr(last) as usize == *previous =>
                            {
                                let mut yuv = (**last_yuv).clone();
                                for &rect in rects {
                                    output.yuv420p_rect(&mut yuv, a.width, a.height, rect);
                                }
                                Arc::new(yuv)
                            }
                            _ => Arc::new(pool.install(|| match enlarge {
                                Some(((fw, fh), (w, h))) => {
                                    crate::render::enlarged_i420(&output.rgb, fw, fh, w, h)
                                }
                                None => output.yuv420p(a.width, a.height),
                            })),
                        }
                    });
                    if let (Some(feed), Some(yuv)) = (&feed, &yuv) {
                        *feed.latest.lock().unwrap() = Some(yuv.clone());
                    }
                    let dropped = match (&tx, yuv) {
                        (Some(tx), Some(yuv)) => {
                            if tx.try_send(yuv.clone()).is_err() {
                                true
                            } else {
                                sent = Some((output.clone(), yuv));
                                false
                            }
                        }
                        (None, Some(yuv)) => {
                            sent = Some((output.clone(), yuv));
                            false
                        }
                        _ => false,
                    };
                    {
                        let mut st = s.stats.lock().unwrap();
                        st.frames += 1;
                        if fresh {
                            st.active_render_ms = render_ms;
                        }
                        st.frame_budget_ms = period.as_secs_f64() * 1000.;
                        st.render_ms = render_ms;
                        st.quality = active;
                        st.detail_width = scene.detail_width();
                        st.render_width = rw;
                        st.render_height = rh;
                        st.simulation_time = cam.time;
                        st.dropped_stream_frames += u64::from(dropped);
                        st.variants = variants.len();
                        if st.renderer.is_empty() || st.frames % 30 == 1 {
                            st.renderer = scene.renderer();
                        }
                    }
                    drop(variants);
                    *s.latest.lock().unwrap() = Some(Arc::new(crate::Latest::new(output, enlarge)));
                    if !refine
                        && fresh
                        && a.quality == crate::Quality::Auto
                        && quality != crate::Quality::Performance
                    {
                        quality = budget.measure(
                            quality,
                            started.elapsed().as_secs_f64() * 1000.,
                            period.as_secs_f64() * 1000.,
                        );
                    }
                    if !still {
                        motion.measure(started.elapsed(), period);
                    }
                    deadline += period;
                    let now = Instant::now();
                    if deadline > now {
                        std::thread::sleep(deadline - now);
                    } else {
                        deadline = now;
                    }
                }
            })?;
        let rtsp_server = match (rtsp, &builtin) {
            (Some(listener), Some(b)) => {
                let _ = shared.rtsp_port.set(listener.local_addr()?.port());
                eprintln!(
                    "AXIS-style simulator RTSP: rtsp://{}{}",
                    listener.local_addr()?,
                    crate::rtsp::PATH
                );
                let audio = sound.as_ref().map(|a| a.feed.clone());
                Some(tokio::spawn(crate::rtsp::serve(
                    listener,
                    b.feed.clone(),
                    audio,
                    shared.clone(),
                )))
            }
            _ => None,
        };
        let mut session = Session {
            running,
            renderer: Some(renderer),
            encoder,
            builtin,
            sound,
            rtsp_server,
        };
        let local = listener.local_addr()?;
        let _ = shared.http_port.set(local.port());
        let discovery = args
            .discovery
            .then(|| crate::discovery::Discovery::start(shared.clone(), local.ip()))
            .flatten();
        eprintln!("AXIS-style simulator: http://{local}");
        let result = axum::serve(listener, server::router(shared, alive))
            .with_graceful_shutdown(shutdown)
            .await;
        if let Some(discovery) = discovery {
            discovery.stop().await;
        }
        session.stop()?;
        result?;
        Ok(())
    }
}
// Cancellation or early errors also stop the renderer and encoder.
struct Session {
    running: Arc<AtomicBool>,
    renderer: Option<std::thread::JoinHandle<()>>,
    encoder: Option<stream::Encoder>,
    builtin: Option<crate::h264::Stream>,
    sound: Option<crate::audio::Stream>,
    rtsp_server: Option<tokio::task::JoinHandle<()>>,
}
impl Session {
    fn stop(&mut self) -> Result<()> {
        self.running.store(false, Ordering::Relaxed);
        if let Some(server) = self.rtsp_server.take() {
            server.abort();
        }
        if let Some(e) = self.encoder.as_mut() {
            e.stop();
        }
        if let Some(thread) = self.renderer.take() {
            thread
                .join()
                .map_err(|_| anyhow::anyhow!("Renderer thread panicked"))?;
        }
        if let Some(b) = self.builtin.as_mut() {
            b.stop();
        }
        if let Some(a) = self.sound.as_mut() {
            a.stop();
        }
        Ok(())
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

/// The scale a moving camera renders at: the largest of a few steps, up to `--motion-scale`, that
/// keeps its frame rate. Cameras sharing a GPU or CPU then all slow down less when they move
/// together, and one moving alone still gets full size. Steps are few and changes held back, as
/// every new size costs the renderer fresh buffers.
struct MotionScale {
    steps: Vec<f32>,
    step: usize,
    /// The mean frame time at this step, in ms, and how many frames it's from.
    mean: f64,
    frames: u32,
    changed: Instant,
}

impl MotionScale {
    fn new(ceiling: f32) -> Self {
        let floor = ceiling.min(0.5);
        let mut steps = vec![ceiling];
        while steps.last().unwrap() - 0.125 > floor - 1e-3 {
            steps.push(steps.last().unwrap() - 0.125);
        }
        Self {
            steps,
            step: 0,
            mean: 0.,
            frames: 0,
            changed: Instant::now(),
        }
    }

    fn scale_at(&self, step: usize) -> f32 {
        self.steps[step]
    }

    fn scale(&self) -> f32 {
        self.scale_at(self.step)
    }

    /// Notes a moving frame's time, stepping down when frames run over the period and up when
    /// the next step's frames (cost grows with pixels) would still fit with room to spare.
    fn measure(&mut self, took: Duration, period: Duration) {
        self.frames += 1;
        // The first frames at a size pay for its buffers.
        if self.frames <= 3 {
            return;
        }
        let ms = took.as_secs_f64() * 1000.;
        self.mean = if self.frames == 4 {
            ms
        } else {
            self.mean * 0.8 + ms * 0.2
        };
        if self.frames < 10 || self.changed.elapsed() < Duration::from_millis(500) {
            return;
        }
        let budget = period.as_secs_f64() * 1000.;
        let next = if self.mean > budget * 0.95 && self.step + 1 < self.steps.len() {
            self.step + 1
        } else if self.step > 0
            && self.mean * f64::from(self.scale_at(self.step - 1) / self.scale()).powi(2)
                < budget * 0.8
        {
            self.step - 1
        } else {
            return;
        };
        self.step = next;
        self.frames = 0;
        self.changed = Instant::now();
    }
}

/// Renders a settled camera's better depth of field away from the camera's thread, so a camera
/// told to move again isn't held up by it. The frame is used only if the camera is still on the
/// view it was rendered for; until then, and while the camera moves, frames keep the fast blur.
struct Settle {
    scene: Arc<Scene>,
    pool: Arc<rayon::ThreadPool>,
    focus: bool,
    aa: bool,
    dof: crate::DepthOfField,
    /// A render under way: the view it's for, and where its frame and cache come back.
    job: Option<(SettledView, std::sync::mpsc::Receiver<SettledFrame>)>,
    /// The cache settled renders use, kept between them.
    spare: Option<crate::render::RenderCache>,
    /// The view whose settled frame the camera's cache holds.
    adopted: Option<SettledView>,
}
/// A settled frame and the cache it was rendered with, sent back from its thread.
type SettledFrame = (Arc<crate::render::Frame>, crate::render::RenderCache);
#[derive(Clone, Copy, PartialEq)]
struct SettledView {
    w: usize,
    h: usize,
    pan: f32,
    tilt: f32,
    zoom: f32,
    focus: f32,
    /// What it was rendered with, so a frame from before a change of setting isn't used.
    dof: crate::DepthOfField,
}
impl Settle {
    fn new(
        scene: Arc<Scene>,
        pool: Arc<rayon::ThreadPool>,
        focus: bool,
        aa: bool,
        dof: crate::DepthOfField,
    ) -> Self {
        Self {
            scene,
            pool,
            focus,
            aa,
            dof,
            job: None,
            spare: None,
            adopted: None,
        }
    }
    /// The depth of field to render this frame with: the settled improvements once their frame for
    /// this view is in `cache`, else the fast blur (`None`). Starts the settled render when needed
    /// and hands its frame to `cache` when it's done.
    fn frame(
        &mut self,
        settled: bool,
        cam: &Camera,
        w: usize,
        h: usize,
        cache: &mut crate::render::RenderCache,
    ) -> Option<crate::DepthOfField> {
        let wanted = settled
            && self.focus
            && self.dof != crate::DepthOfField::ORIGINAL
            && !self.scene.changes_with_time();
        let view = SettledView {
            w,
            h,
            pan: cam.actual.pan,
            tilt: cam.actual.tilt,
            zoom: cam.actual.zoom,
            focus: cam.actual.focus,
            dof: self.dof,
        };
        if self.adopted.is_some_and(|v| v != view) {
            self.adopted = None;
        }
        if let Some((for_view, done)) = &self.job {
            match done.try_recv() {
                Ok((frame, spare)) => {
                    let for_view = *for_view;
                    self.job = None;
                    self.spare = Some(spare);
                    if wanted
                        && for_view == view
                        && self
                            .scene
                            .adopt_settled(cam, w, h, self.focus, self.aa, self.dof, frame, cache)
                    {
                        self.adopted = Some(view);
                    }
                }
                Err(std::sync::mpsc::TryRecvError::Disconnected) => self.job = None,
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
            }
        }
        if !wanted {
            return None;
        }
        if self.adopted == Some(view) {
            return Some(self.dof);
        }
        if self.job.is_none() {
            let (scene, pool, cam) = (self.scene.clone(), self.pool.clone(), cam.clone());
            let (focus, aa, dof) = (self.focus, self.aa, self.dof);
            let mut spare = self.spare.take().unwrap_or_default();
            let (send, done) = std::sync::mpsc::channel();
            let started = std::thread::Builder::new()
                .name("axis-settle".into())
                .spawn(move || {
                    let frame = pool
                        .install(|| scene.render_settled(&cam, w, h, focus, aa, dof, &mut spare));
                    let _ = send.send((frame, spare));
                });
            if started.is_ok() {
                self.job = Some((view, done));
            }
        }
        None
    }
}
