# axis-simulator

A Rust library and CLI that load a `scene.json` asset bundle, validate it, render a CPU PTZ camera, and host an AXIS-style HTTP control API. Video is served as a camera serves it: RTSP from the process itself (H.264 encoded with a bundled OpenH264), MJPEG and JPEG snapshots over HTTP. Optional FFmpeg output can instead publish H.264 to an external RTSP server such as MediaMTX. Blender is an offline asset-authoring tool and is not required at runtime.

## CLI

Builds with the workspace's toolchain (`rust-toolchain.toml`) and a C compiler (OpenH264 builds from source). Nothing else is needed at runtime; FFmpeg with libx264 only for `--rtsp`.

From the repository root:

```sh
cargo build --release --locked -p axis-simulator
target/release/axis-simulator --assets examples/fox --validate
target/release/axis-simulator --assets examples/fox --aa --rtsp-listen 127.0.0.1:8554
# Publish to an existing RTSP server instead (the Raspberry Pi deployment does this):
target/release/axis-simulator --assets examples/serval --aa \
  --width 1280 --height 720 --threads 6 \
  --rtsp rtsp://127.0.0.1:8556/axis-media/media.amp
```

`--validate` decodes every referenced payload and exits with a JSON report or a nonzero error. `--benchmark 120 --output output/frame.png` measures moving renders without pacing. `--help` lists all options. CLI defaults are 1280 × 720, 30 fps, six workers, loopback HTTP on port 8080; enable mipmap antialiasing with `--aa`. `--rtsp-listen ADDR` serves `rtsp://ADDR/axis-media/media.amp`. Stream profiles default to `stream` (the output), `hq` and `lq`; `--stream-profile 'NAME=resolution=1920x1080&fps=30'` (repeatable) or `--stream-profiles profiles.json` (an array of `{"name","description","parameters"}`) replace or add profiles by name, and `--max-variants N` caps how many other sizes and rates may run at once (0 serves only the output); `--serve-output-when-busy` sends the output rather than refusing a request over the cap. See [video](docs/http-api.md#stream-profiles-and-video-parameters). `--audio FILE` loops an AAC file (ADTS `.aac`) as the stream's audio track (built-in RTSP, or FFmpeg with `--rtsp`); clients leave it out with `audio=0`. See [audio](docs/http-api.md#audio). Depth of field is a fast blur while the camera moves; once it settles (no pan, tilt or zoom for 250 ms, focus still), one frame is rendered, on a thread of its own so a new command isn't held up, with better depth of field: blur spread front over back so out-of-focus objects lose their hard outlines, denser sample discs, and brighter highlights. `--depth-of-field original` keeps the fast blur throughout, or name the improvements (`spread,smooth,highlights`); `SimulatorConfig::depth_of_field` and `Scene::render_with` do the same in the library, and `Controls::set_depth_of_field` changes it while the camera runs.

Packaged scene bundles live in the `examples/` folder of the standalone axis-simulator repository; the commands above assume a copy of one there.

### Bake a camera from a scan

`--bake-splat` turns a Gaussian splat scan of a real place (a `.ply` in the 3D Gaussian Splatting layout, or an `.spz`, versions 2 to 4) into a scene bundle, as the app's scan editor does:

```sh
target/release/axis-simulator --bake-splat room.spz --bake-out scenes/room-cam \
  --bake-at=-2.0,1.35,1.75 --bake-yaw 122 --bake-indoors
target/release/axis-simulator --assets scenes/room-cam --validate
```

`--bake-at X,Y,Z` is the camera's place in metres (X right, Y forward, Z up; default: where the scan is densest, 1.5 m above its floor) and `--bake-yaw` the way its home view faces, in degrees right of +Y. `--bake-indoors` draws darkness, not sky, where the scan has nothing. `--bake-cleanup light|strong` drops the large soft gaussians phone scans leave in the air, `--bake-size` sets the face size (2048 by default), and `--bake-up y-down|y-up|z-up` overrides the file format's axis habit (PLY is read as Y down, SPZ as Y up). The command prints the scan's extent and floor height, which help in choosing a place. Everything runs on the CPU: six 2048-pixel faces of a two-million-gaussian scan take a second or two.

In the library this is the `splat` module: `Splat::load`, `splat::render` (any view, for a preview) and `splat::bake`.

## Embed the library

Add a path dependency during local development:

```toml
[dependencies]
axis-simulator = { git = "https://github.com/changesbyjames/axis-simulator" }
anyhow = "1"
tokio = { version = "1", features = ["rt-multi-thread", "macros", "signal"] }
```

```rust,no_run
use axis_simulator::{Simulator, SimulatorConfig};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut config = SimulatorConfig::new("assets/my-scene");
    config.listen = "127.0.0.1:8080".into();
    config.rtsp_listen = Some("127.0.0.1:8554".into());
    let simulator = Simulator::load(config)?;
    simulator.run(async { let _ = tokio::signal::ctrl_c().await; }).await
}
```

`SimulatorConfig::new` enables autofocus rendering and AA by default. `Simulator::load` validates and decodes the bundle before hosting. `Simulator::new` accepts an already loaded `Scene`. `Simulator::serve` accepts your own Tokio listener (including one bound to port zero); `Simulator::serve_with` also takes your own RTSP listener. The shutdown future belongs to the caller; the library installs no process signal handlers and no global Rayon configuration. Each simulator owns its worker pool. Shutdown or cancellation stops its renderer and encoder. `SimulatorConfig::profiles`, `max_variants` and `serve_output_when_busy` set the stream profiles, the variant cap and what a request over it gets; `Simulator::controls()` returns `Controls`, which change a running camera's model, stream profiles, light level, IR cut filter and IR illuminator.

Use `validate_assets(Path::new("assets/my-scene"))` for a full validation report, or `Manifest::read` for metadata/path validation only. `Scene`, `Frame`, and the `camera` module are also exposed for direct rendering. Direct `Scene::render` callers must supply even dimensions in 32..4096 × 32..2160 and a valid camera; the hosted API checks its configuration before starting.

## Interfaces and asset contract

- [Scene format and validation](docs/scene-format.md)
- [HTTP controls, snapshots and simulation clock](docs/http-api.md)
- RTSP (with `--rtsp-listen`): `rtsp://127.0.0.1:8554/axis-media/media.amp`
- MJPEG: `http://127.0.0.1:8080/axis-cgi/mjpg/video.cgi`
- JPEG: `http://127.0.0.1:8080/axis-cgi/jpg/image.cgi`
- Status: `http://127.0.0.1:8080/sim/state`
- Readiness: `http://127.0.0.1:8080/health`
- Day/night and IR: `http://127.0.0.1:8080/sim/daynight`, `ptz.cgi?ircutfilter=`, `lightcontrol.cgi` ([details](docs/http-api.md#day-and-night))

This implements a documented AXIS/VAPIX-style subset, not a certified Axis device or full ONVIF implementation. It has no authentication; use loopback or an isolated development network.

## Renderer

Linear-light cubemap sampling supports optional trilinear mipmaps. Depth-aware defocus rejects background samples across depth discontinuities and separately composites cropped foreground RGBA/depth layers. HD rendering evaluates blur on a half-resolution grid while keeping focused color, depth, IDs and AF full resolution. Foreground order uses parallel world-Y proxy planes. This is a fixed-optical-centre simulator, not a general moving 3D camera or runtime path tracer.

The `vehicle_enabled` manifest flag preserves the optional procedural harbor vehicle; disable it for general scenes. Sky color comes entirely from the static Blender bake; no procedural sky animation is added.

## Streaming

The built-in RTSP server answers OPTIONS, DESCRIBE, SETUP, PLAY, PAUSE, TEARDOWN and GET/SET_PARAMETER at `/axis-media/media.amp`, and sends H.264 Constrained Baseline as RTP (RFC 6184 single NAL and FU-A packets), interleaved over the RTSP TCP connection or as unicast UDP, whichever the client asks for first. Multicast gets `461 Unsupported Transport`. It encodes only while a client is playing, at the configured rate with a keyframe every two seconds, and starts each client on a fresh keyframe. A client may name a stream profile or give Axis video parameters (`resolution`, `fps`, `videokeyframeinterval`, `videomaxbitrate`, `compression`) for another size or rate: that variant is derived from the rendered frame and gets its own encoder only while someone watches it, so the default stream costs exactly what it did. There is no RTCP and no authentication.

OpenH264 is Cisco's BSD-licensed encoder, compiled from source by the `openh264` crate. Cisco's H.264 patent licence covers only binaries Cisco distributes, not builds from source; consider that before distributing binaries.

The hosted renderer caches projection, depth, and object IDs while pan/tilt/zoom are unchanged. For static scenes (`vehicle_enabled: false`), finished frames are reused until camera pose, focus, optics, or render settings change, regardless of elapsed simulation time. The optional legacy vehicle still invalidates frames as it moves. The standalone `Scene::render` and CLI benchmark remain uncached, so benchmark timings measure complete moving renders.

### Rendering quality

The CLI and library default to `--quality performance`. The desktop app defaults to `auto`. Renderer selection is separate from quality. On a CPU the original rendering path always applies.

| Quality     | GPU behaviour                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| performance | Original moving shader and CPU finishing passes                                                                                                                  |
| balanced    | Standard assets, GPU animation compositing and filtered depth of field                                                                                           |
| high        | Detailed assets when available, full-resolution blur                                                                                                             |
| ultra       | High with denser lens sampling and supersampled background edges                                                                                                 |
| auto        | Starts at Balanced sampling and adjusts between Balanced and High using fresh frame times. Settled still scenes get a High pass. Linux ARM stays on Performance. |

Auto admits at most two detailed scenes per process, counting explicit High and Ultra cameras toward that limit. Explicit selections can exceed it. The limit controls asset loading at startup. Changing sampling during motion keeps the loaded textures resident. The GPU handles up to two animation clips without other foreground layers or the legacy vehicle. Mixed stacks retain Performance compositing. The CPU still decompresses clip frames. Use a fixed quality for repeatable `--benchmark` runs, since adaptive sampling runs in the live camera loop.

### Constrained CPU hosts

`--renderer auto` (the default) times a few moving frames on the GPU (through wgpu: Metal, Vulkan or DX12) and on the CPU when the camera starts, and draws moving frames on the GPU if it's about as fast or faster; it logs both times. On a Raspberry Pi 5 the GPU is a little faster and takes most of a moving frame's work off the CPU; the camera's user needs the `render` group to open it (the Pi deployer adds it). `--renderer gpu` insists on the GPU and `--renderer cpu` never tries it. With the default Performance quality, the CPU handles settled depth of field and animation compositing. While the camera moves, the CPU evaluates the blur on a coarser grid. `--bitrate KBPS` sets the output's H.264 budget, by default 1000 below 720p and 3000 from 720p.

`--motion-scale 0.75` renders moving PTZ/manual-focus views at up to 75% of output dimensions and restores full detail after settling. A moving camera that can't keep its frame rate (several cameras panning on one GPU, say) steps its render size down, to half at most, and back up once frames have room again. `--encoder-preset ultrafast` reduces FFmpeg's H.264 encoding work at a compression-quality cost. Defaults remain full-resolution rendering and `veryfast` encoding; the native Pi deployer opts into the faster settings. RTSP publishing has an independent frame clock and repeats the latest image during slower renders, so rendering delays do not accumulate as playback lag.
