use crate::Scene;
use crate::camera::Camera;
use crate::{Simulator, SimulatorConfig};
use anyhow::{Context, Result, ensure};
use clap::Parser;
use std::{path::PathBuf, time::Instant};

#[derive(Parser, Clone)]
#[command(
    version,
    about = "CPU PTZ camera simulator with Blender cubemaps and Axis-style controls"
)]
struct Args {
    #[arg(long)]
    assets: Option<PathBuf>,
    /// Validate the complete scene bundle and exit without hosting.
    #[arg(long)]
    validate: bool,
    #[arg(long, default_value_t = 1280)]
    width: usize,
    #[arg(long, default_value_t = 720)]
    height: usize,
    #[arg(long, default_value_t = 30)]
    fps: u32,
    #[arg(long, default_value = "127.0.0.1:8080")]
    listen: String,
    /// Publish through FFmpeg to an existing RTSP server (e.g. MediaMTX).
    #[arg(long)]
    rtsp: Option<String>,
    #[arg(long, default_value = "ffmpeg")]
    ffmpeg: String,
    /// Serve RTSP from this process at ADDR (e.g. 127.0.0.1:8554), path /axis-media/media.amp.
    /// No FFmpeg or RTSP server needed; RTP is sent interleaved over TCP.
    #[arg(long, value_name = "ADDR")]
    rtsp_listen: Option<String>,
    /// Camera model JSON (lens, speeds, limits, home, PTZ); see models/. Default: the scene's lens
    /// with the simulator's standard PTZ.
    #[arg(long, value_name = "FILE")]
    model: Option<PathBuf>,
    /// Pack the PNG animation frames bake_animation.py wrote into this bundle as .anim clips
    /// (temporally compressed), and point scene.json at them; then exit.
    #[arg(long, value_name = "BUNDLE")]
    pack_animations: Option<PathBuf>,
    /// How packed animations store colour: `ycbcr` (lossless luma, 4:2:0 chroma) or `jpeg:QUALITY`.
    #[arg(long, value_name = "ENCODING", default_value = "ycbcr")]
    anim_colour: String,
    /// Advertise as an Axis camera over Bonjour, UPnP and WS-Discovery (needs a --listen
    /// address other machines can reach, e.g. 0.0.0.0:8080).
    #[arg(long)]
    discovery: bool,
    /// The MAC (and serial number) to report, e.g. ACCC8E1A2B3C. Default: derived from --assets.
    #[arg(long, value_parser = parse_mac)]
    mac: Option<[u8; 6]>,
    /// Render N moving frames without pacing; save last frame and print timings.
    #[arg(long)]
    benchmark: Option<u32>,
    #[arg(long, default_value = "output/frame.png")]
    output: PathBuf,
    #[arg(long)]
    no_focus: bool,
    /// Trilinear mipmap antialiasing for baked scene color.
    #[arg(long)]
    aa: bool,
    #[arg(long, default_value_t = 6)]
    threads: usize,
    /// What draws moving frames: auto (the GPU if there's one wgpu can use, else the CPU), cpu
    /// or gpu (fail without one). Performance mode finishes settled frames on the CPU.
    #[arg(long, default_value = "auto")]
    renderer: crate::Renderer,
    /// GPU quality. Performance preserves the original CPU/GPU path.
    #[arg(long, value_enum, default_value = "performance")]
    quality: crate::Quality,
    /// Render moving views at up to this fraction of output resolution (less, down to half, when
    /// frames can't keep up), then refine when settled.
    #[arg(long, default_value_t = 1.0)]
    motion_scale: f32,
    #[arg(long, default_value = "veryfast")]
    encoder_preset: String,
    /// The output stream's H.264 bitrate in kbit/s. Defaults to a real Axis camera's budget for
    /// the output size: 1000 below 720p, 3000 from 720p.
    #[arg(long, value_name = "KBPS")]
    bitrate: Option<u32>,
    /// A stream profile clients can name with `streamprofile=`, as NAME=PARAMETERS in the
    /// camera's URL syntax, e.g. 'hq=resolution=1920x1080&fps=30&videomaxbitrate=6000'.
    /// Repeatable; replaces the default of the same name (stream, hq, lq) or adds one.
    #[arg(long, value_name = "NAME=PARAMS")]
    stream_profile: Vec<String>,
    /// Stream profiles as a JSON array of {"name", "description", "parameters"}, laid over the
    /// defaults like --stream-profile (which is applied after the file).
    #[arg(long, value_name = "FILE")]
    stream_profiles: Option<PathBuf>,
    /// How many video variants (a size, rate or bitrate other than the output's, from a profile
    /// or URL parameters) may run at once. 0 serves only the output.
    #[arg(long, default_value_t = 3)]
    max_variants: usize,
    /// When a stream asks for a variant and no slot is free, send the output instead of refusing
    /// it (RTSP 453, MJPEG 503). Use with --max-variants 0 to serve one stream whatever is asked.
    #[arg(long)]
    serve_output_when_busy: bool,
    /// The depth-of-field improvements a settled camera gets: `all` (the default), `original`
    /// (the fast blur throughout), or a comma-separated list of spread, smooth and highlights.
    #[arg(long, default_value = "all", value_parser = parse_depth_of_field)]
    depth_of_field: crate::DepthOfField,
    /// The scene's light level at start, 0 (dark) to 1 (full daylight); see /sim/daynight.
    #[arg(long, default_value_t = 1.0)]
    light: f32,
    /// The IR cut filter at start: on (day), off (night) or auto (follows the light).
    #[arg(long, default_value = "auto", value_parser = ["on", "off", "auto"])]
    ir_cut_filter: String,
    /// An AAC file (ADTS, `.aac`) to loop as the camera's audio: an RTSP audio track, sent as the
    /// file has it, that a client leaves out with `audio=0`. Off by default.
    #[arg(long, value_name = "FILE")]
    audio: Option<PathBuf>,
    /// Bake a scene bundle from a Gaussian splat scan (.ply or .spz) into --bake-out, then exit.
    #[arg(long, value_name = "FILE", requires = "bake_out")]
    bake_splat: Option<PathBuf>,
    /// The folder --bake-splat writes the bundle to.
    #[arg(long, value_name = "DIR")]
    bake_out: Option<PathBuf>,
    /// Where in the scan the camera is, as X,Y,Z in metres (X right, Y forward, Z up). Default:
    /// where the scan is densest, 1.5 m above its floor.
    #[arg(long, value_name = "X,Y,Z", value_parser = parse_point, allow_hyphen_values = true)]
    bake_at: Option<[f32; 3]>,
    /// Which way the camera's home view faces, in degrees right of the scan's +Y.
    #[arg(
        long,
        value_name = "DEGREES",
        default_value_t = 0.0,
        allow_hyphen_values = true
    )]
    bake_yaw: f32,
    /// The side of each baked cube face in pixels.
    #[arg(long, value_name = "PIXELS", default_value_t = 2048)]
    bake_size: usize,
    /// The scan is of a room: draw darkness, not sky, where it has nothing.
    #[arg(long)]
    bake_indoors: bool,
    /// Remove floaters (large soft gaussians hanging in the air): off, light or strong.
    #[arg(long, value_name = "LEVEL", default_value = "off", value_parser = ["off", "light", "strong"])]
    bake_cleanup: String,
    /// Which way up the scan file is: auto (the format's convention), y-down, y-up or z-up.
    #[arg(long, value_name = "AXIS", default_value = "auto", value_parser = ["auto", "y-down", "y-up", "z-up"])]
    bake_up: String,
}
/// Run the command-line interface, optionally supplying a project-specific asset default.
pub async fn run(default_assets: Option<PathBuf>) -> Result<()> {
    let args = Args::parse();
    if let Some(bundle) = &args.pack_animations {
        let colour = match args.anim_colour.as_str() {
            "ycbcr" => crate::anim::Colour::Ycbcr420,
            s => match s.strip_prefix("jpeg:").and_then(|q| q.parse::<u8>().ok()) {
                Some(q) if (1..=100).contains(&q) => crate::anim::Colour::Jpeg(q),
                _ => anyhow::bail!("--anim-colour must be ycbcr or jpeg:1..100"),
            },
        };
        return pack_animations(bundle, colour);
    }
    if let Some(file) = &args.bake_splat {
        return bake_splat(file, &args);
    }
    let assets = args
        .assets
        .clone()
        .or(default_assets)
        .ok_or_else(|| anyhow::anyhow!("Supply --assets <directory containing scene.json>"))?;
    if args.validate {
        println!(
            "{}",
            serde_json::to_string_pretty(&crate::validate_assets(&assets)?)?
        );
        return Ok(());
    }
    ensure!(
        (32..=4096).contains(&args.width)
            && (32..=2160).contains(&args.height)
            && args.width % 2 == 0
            && args.height % 2 == 0,
        "Use even dimensions in 32..4096 x 32..2160"
    );
    ensure!(
        (1..=120).contains(&args.fps) && (1..=64).contains(&args.threads),
        "fps must be 1..120 and threads 1..64"
    );
    let model = match &args.model {
        Some(path) => crate::CameraModel::from_json(
            &std::fs::read_to_string(path).with_context(|| format!("Read {}", path.display()))?,
        )
        .with_context(|| format!("Camera model {}", path.display()))?,
        None => crate::CameraModel::default(),
    };
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(args.threads)
        .build()?;
    let scene = pool.install(|| Scene::load_for(&assets, args.quality, args.renderer))?;
    if let Some(n) = args.benchmark {
        ensure!(n > 0, "Benchmark frame count must be positive");
        let mut scene = scene;
        let chosen = pool.install(|| {
            scene.use_renderer(
                args.renderer,
                args.width,
                args.height,
                !args.no_focus,
                args.aa,
            )
        })?;
        eprintln!(
            "Renderer: {chosen}, {:?}, forward face {} px",
            scene.quality(),
            scene.detail_width()
        );
        let mut cam = Camera::new(model.clone(), scene.manifest().optics);
        cam.velocity[0] = 20.;
        let start = Instant::now();
        let mut times = Vec::new();
        let mut last = None;
        // One cache throughout, as a running camera keeps.
        let mut cache = crate::render::RenderCache::default();
        let dof = (scene.quality() != crate::Quality::Performance).then_some(args.depth_of_field);
        for _ in 0..n {
            cam.tick(1. / args.fps as f32);
            let call = Instant::now();
            let frame = pool.install(|| {
                scene.render_cached(
                    &cam,
                    args.width,
                    args.height,
                    !args.no_focus,
                    args.aa,
                    dof,
                    &mut cache,
                )
            });
            cam.af_distance = frame.af_distance;
            times.push(call.elapsed().as_secs_f64() * 1000.);
            last = Some(frame);
        }
        let elapsed = start.elapsed().as_secs_f64();
        times.sort_by(f64::total_cmp);
        let frame = last.unwrap();
        if let Some(p) = args.output.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(p)?;
        }
        image::save_buffer(
            &args.output,
            &frame.rgb,
            args.width as u32,
            args.height as u32,
            image::ColorType::Rgb8,
        )?;
        println!(
            "{}",
            serde_json::json!({"frames":n,"width":args.width,"height":args.height,"fps":n as f64/elapsed,"mean_ms":times.iter().sum::<f64>()/n as f64,"p95_ms":times[((n as f64*0.95)as usize).min(n as usize-1)],"output":args.output})
        );
        return Ok(());
    }
    drop(pool);
    let mut profiles: Vec<crate::StreamProfile> = match &args.stream_profiles {
        Some(path) => serde_json::from_str(
            &std::fs::read_to_string(path).with_context(|| format!("Read {}", path.display()))?,
        )
        .with_context(|| format!("Stream profiles {}", path.display()))?,
        None => Vec::new(),
    };
    for spec in &args.stream_profile {
        let (name, parameters) = spec
            .split_once('=')
            .context("--stream-profile takes NAME=PARAMETERS")?;
        profiles.retain(|p| p.name != name);
        profiles.push(crate::StreamProfile::new(name, "", parameters));
    }
    let mut config = SimulatorConfig::new(assets);
    config.profiles = Some(crate::StreamProfile::merged(
        args.width,
        args.height,
        args.fps,
        &profiles,
    ));
    config.max_variants = args.max_variants;
    config.serve_output_when_busy = args.serve_output_when_busy;
    config.quality = args.quality;
    config.depth_of_field = args.depth_of_field;
    config.daynight.light = args.light;
    config.daynight.ir_cut_filter = crate::IrCutFilter::parse(&args.ir_cut_filter)?;
    config.width = args.width;
    config.height = args.height;
    config.fps = args.fps;
    config.listen = args.listen;
    config.rtsp = args.rtsp;
    config.ffmpeg = args.ffmpeg;
    config.rtsp_listen = args.rtsp_listen;
    config.model = model;
    config.discovery = args.discovery;
    config.mac = args.mac;
    config.focus = !args.no_focus;
    config.antialiasing = args.aa;
    config.threads = args.threads;
    config.renderer = args.renderer;
    config.motion_scale = args.motion_scale;
    config.encoder_preset = args.encoder_preset;
    config.bitrate = args.bitrate.map(|kbps| kbps.saturating_mul(1000));
    config.audio = args.audio;
    Simulator::new(scene, config)?.run(shutdown_signal()).await
}
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                .expect("install SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn parse_mac(s: &str) -> Result<[u8; 6], String> {
    let hex: String = s.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    if hex.len() != 12
        || s.chars()
            .any(|c| !c.is_ascii_hexdigit() && c != ':' && c != '-')
    {
        return Err("expected 12 hex digits, e.g. ACCC8E1A2B3C".into());
    }
    let mut mac = [0u8; 6];
    for (i, b) in mac.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).map_err(|e| e.to_string())?;
    }
    Ok(mac)
}

fn parse_point(s: &str) -> Result<[f32; 3], String> {
    let values: Vec<f32> = s
        .split(',')
        .map(|v| v.trim().parse::<f32>().map_err(|e| e.to_string()))
        .collect::<Result<_, _>>()?;
    <[f32; 3]>::try_from(values).map_err(|_| "expected three numbers, e.g. 1.5,-2,1.8".to_string())
}

/// Bakes a scene bundle from a splat scan, as `--bake-splat` asks.
fn bake_splat(file: &std::path::Path, args: &Args) -> Result<()> {
    use crate::splat::{Bake, Cleanup, Splat, Surroundings, Up, bake};
    let out = args
        .bake_out
        .as_ref()
        .context("--bake-splat needs --bake-out")?;
    let up = match args.bake_up.as_str() {
        "y-down" => Up::YDown,
        "y-up" => Up::YUp,
        "z-up" => Up::ZUp,
        _ => Up::Auto,
    };
    let started = Instant::now();
    let splat = Splat::load(file, up)?;
    let (lo, hi) = splat.extent(0.01);
    let floor = splat.floor();
    let centre = splat.centre();
    let position = args.bake_at.unwrap_or([centre[0], centre[1], floor + 1.5]);
    println!(
        "{} gaussians in {:.1}s; the scan spans X {:.1} to {:.1}, Y {:.1} to {:.1}, Z {:.1} to {:.1} m, floor near Z {:.2}",
        splat.len(),
        started.elapsed().as_secs_f32(),
        lo[0],
        hi[0],
        lo[1],
        hi[1],
        lo[2],
        hi[2],
        floor
    );
    if splat.roofed(position) != args.bake_indoors {
        println!(
            "Note: the camera {}",
            if args.bake_indoors {
                "looks to be under open sky; --bake-indoors draws darkness there"
            } else {
                "looks to be under a ceiling; --bake-indoors draws darkness, not sky, through any gaps"
            }
        );
    }
    let settings = Bake {
        name: file
            .file_stem()
            .map_or_else(|| "Scan".into(), |s| s.to_string_lossy().into_owned()),
        position,
        yaw: args.bake_yaw,
        face_size: args.bake_size,
        surroundings: if args.bake_indoors {
            Surroundings::Indoors
        } else {
            Surroundings::Outdoors
        },
        cleanup: match args.bake_cleanup.as_str() {
            "light" => Cleanup::Light,
            "strong" => Cleanup::Strong,
            _ => Cleanup::Off,
        },
    };
    let started = Instant::now();
    bake(&splat, &settings, out, |_| {})?;
    println!(
        "Baked {} from {:?} in {:.1}s",
        out.display(),
        settings.position,
        started.elapsed().as_secs_f32()
    );
    Ok(())
}

/// Packs each animation whose scene.json entry still lists PNG frames (as bake_animation.py writes
/// it) into `<name>.anim`, and rewrites the entry to reference the clip. The PNGs stay.
fn pack_animations(bundle: &std::path::Path, colour: crate::anim::Colour) -> Result<()> {
    use crate::anim::{Cut, pack};
    let path = bundle.join("scene.json");
    let mut manifest: serde_json::Value = serde_json::from_slice(
        &std::fs::read(&path).with_context(|| format!("Read {}", path.display()))?,
    )?;
    let faces: Vec<String> = manifest["faces"]
        .as_array()
        .context("scene.json has no faces")?
        .iter()
        .map(|f| f["name"].as_str().unwrap_or_default().to_owned())
        .collect();
    let animations = manifest["animations"]
        .as_array_mut()
        .context("scene.json has no animations")?;
    for entry in animations.iter_mut() {
        let Some(table) = entry.get("frames").and_then(|f| f.as_array()).cloned() else {
            continue;
        };
        let name = entry["name"]
            .as_str()
            .context("Animation without a name")?
            .to_owned();
        let fps = entry["fps"].as_f64().context("Animation without fps")? as f32;
        // Decode the frames, then re-quantise depth onto one range for the whole clip.
        let mut frames: Vec<Vec<(Cut, Vec<f32>)>> = Vec::new();
        let (mut near, mut far) = (f32::MAX, f32::MIN);
        for (fi, cuts) in table.iter().enumerate() {
            let mut out = Vec::new();
            for c in cuts.as_array().context("Frame isn't a list of cutouts")? {
                let face = faces
                    .iter()
                    .position(|n| c["face"] == n.as_str())
                    .with_context(|| format!("Frame {fi}: unknown face"))?
                    as u8;
                let crop: Vec<u32> = c["crop"]
                    .as_array()
                    .context("crop")?
                    .iter()
                    .map(|v| v.as_u64().unwrap_or(0) as u32)
                    .collect();
                let rgba = image::open(crate::assets::asset_path(
                    bundle,
                    c["rgba"].as_str().context("rgba")?,
                )?)?
                .to_rgba8();
                let codes = image::open(crate::assets::asset_path(
                    bundle,
                    c["depth"].as_str().context("depth")?,
                )?)?
                .to_luma16();
                ensure!(
                    crop.len() == 4
                        && rgba.dimensions() == (crop[2], crop[3])
                        && codes.dimensions() == (crop[2], crop[3]),
                    "Frame {fi}: images don't match the crop"
                );
                let range: Vec<f32> = c["depth_range"]
                    .as_array()
                    .context("depth_range")?
                    .iter()
                    .map(|v| v.as_f64().unwrap_or(0.) as f32)
                    .collect();
                let metres: Vec<f32> = codes
                    .pixels()
                    .map(|p| {
                        if p[0] == 0 {
                            0.
                        } else {
                            range[0] + (p[0] - 1) as f32 / 65534. * (range[1] - range[0])
                        }
                    })
                    .collect();
                for &z in metres.iter().filter(|&&z| z > 0.) {
                    near = near.min(z);
                    far = far.max(z);
                }
                let size = c["size"].as_u64().context("size")? as u32;
                out.push((
                    Cut {
                        face,
                        size,
                        crop: [crop[0], crop[1], crop[2], crop[3]],
                        rgba: rgba.into_raw(),
                        depth: Vec::new(),
                    },
                    metres,
                ));
            }
            frames.push(out);
        }
        ensure!(near <= far, "Animation {name} has no depth");
        // Depth only drives defocus, autofocus and occlusion: 2 mm steps are ample, and much
        // smoother (so smaller) than spreading 16 bits over the range.
        let quantum = ((far - near) / 65534.).max(0.002);
        let frames: Vec<Vec<Cut>> = frames
            .into_iter()
            .map(|cuts| {
                cuts.into_iter()
                    .map(|(mut cut, metres)| {
                        cut.depth = metres
                            .iter()
                            .map(|&z| {
                                if z <= 0. {
                                    0
                                } else {
                                    1 + ((z - near) / quantum).round() as u16
                                }
                            })
                            .collect();
                        cut
                    })
                    .collect()
            })
            .collect();
        let (packed, stats) = pack(&frames, faces.len(), fps, near, quantum, colour)?;
        let file = format!("{name}.anim");
        std::fs::write(bundle.join(&file), &packed)?;
        println!(
            "{name}: {} frames at {fps} fps, colour {colour:?}: {:.1} MB as decoded layers -> {:.2} MB packed ({:.1}x); colour PSNR {:.1} dB, depth error {:.1} mm, decode {:.2} ms/frame",
            frames.len(),
            stats.source_bytes as f64 / 1e6,
            stats.packed_bytes as f64 / 1e6,
            stats.source_bytes as f64 / stats.packed_bytes as f64,
            stats.colour_psnr,
            stats.depth_error_mm,
            stats.decode_ms
        );
        *entry = serde_json::json!({"name": name, "object_id": entry["object_id"], "plane_y": entry["plane_y"], "file": file});
    }
    std::fs::write(&path, serde_json::to_string_pretty(&manifest)? + "\n")?;
    Ok(())
}

fn parse_depth_of_field(value: &str) -> Result<crate::DepthOfField, String> {
    match value {
        "all" => return Ok(crate::DepthOfField::ALL),
        "original" | "none" => return Ok(crate::DepthOfField::ORIGINAL),
        _ => {}
    }
    let mut dof = crate::DepthOfField::ORIGINAL;
    for part in value.split(',') {
        match part.trim() {
            "spread" => dof.spread = true,
            "smooth" => dof.smooth = true,
            "highlights" => dof.highlights = true,
            other => {
                return Err(format!(
                    "unknown depth-of-field improvement {other:?}: use all, original, or spread, smooth, highlights"
                ));
            }
        }
    }
    Ok(dof)
}
