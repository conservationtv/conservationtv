# HTTP API

## Camera controls

GET query strings or POST form bodies are accepted by both `/axis-cgi/com/ptz.cgi` and `/axis-cgi/com/ptzconfig.cgi`.

```sh
curl 'http://127.0.0.1:8080/axis-cgi/com/ptz.cgi?pan=25&tilt=-5&zoom=2500'
curl 'http://127.0.0.1:8080/axis-cgi/com/ptz.cgi?query=position'
curl 'http://127.0.0.1:8080/axis-cgi/com/ptz.cgi?continuouspantiltmove=30,0'
curl 'http://127.0.0.1:8080/axis-cgi/com/ptz.cgi?move=stop'
curl 'http://127.0.0.1:8080/axis-cgi/com/ptz.cgi?focus=9000&autofocus=off'
curl 'http://127.0.0.1:8080/axis-cgi/com/ptz.cgi?autofocus=on'
curl 'http://127.0.0.1:8080/axis-cgi/com/ptzconfig.cgi?setserverpresetname=Dock'
curl 'http://127.0.0.1:8080/axis-cgi/com/ptz.cgi?gotoserverpresetname=Dock'
```

Supported parameters:

| Parameter                                                               | Behavior                                                                                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `pan`, `tilt`                                                           | Absolute degrees; pan wraps at ±180°, tilt is −89° to +89°                                                          |
| `rpan`, `rtilt`                                                         | Relative degrees from actual position                                                                               |
| `areazoom`                                                              | `x,y,z`: centre on pixel (x, y) and zoom by z/100 (200 halves the field of view, 50 doubles it)                     |
| `center`                                                                | `x,y`: centre on pixel (x, y) without zooming                                                                       |
| `imagewidth`, `imageheight`                                             | The image size `areazoom`/`center` pixels refer to; default the output size                                         |
| `zoom`, `rzoom`                                                         | 1–9999 position, mapping to 70°–5.83° horizontal FOV                                                                |
| `focus`, `rfocus`                                                       | 1–9999, mapping to 1–1000 m reciprocal distance; disables AF                                                        |
| `autofocus`                                                             | `on` or `off`; center-region median depth drives gradual focus settling                                             |
| `continuouspantiltmove`                                                 | Two comma-separated speeds in −100…100                                                                              |
| `continuouszoommove`, `continuousfocusmove`                             | Speed in −100…100; zero stops that axis                                                                             |
| `speed`                                                                 | 1–100; default 50, giving 45°/s pan and 30°/s tilt                                                                  |
| `move`                                                                  | `home` or `stop`                                                                                                    |
| `setserverpresetname`, `gotoserverpresetname`, `removeserverpresetname` | In-memory named presets, maximum 64                                                                                 |
| `query`                                                                 | `position`, `limits`, `speed`, `presetposcam`, `presetposall`                                                       |
| `ircutfilter`                                                           | `on` (filter in: day, colour), `off` (filter out: night, monochrome) or `auto`; see [Day and night](#day-and-night) |
| `camera`                                                                | Only channel `1`                                                                                                    |

Commands set targets; position queries report the actual position while moving. Invalid/unsupported parameters return HTTP 400 without partially applying the request. Presets survive resets only if the caller stores and recreates them: reset clears all state.

This is a documented VAPIX-style subset, **not an exact profile of a particular Axis product**. It does not implement ONVIF, digest authentication, numbered presets, acceleration/backlash, command delay, or image-analysis autofocus. Unsupported commands are rejected rather than silently accepted. The RTSP path is Axis-shaped, but matching a real device's full behavior requires its profile and the consuming application's calls.

## Video

| URL                                     | Behavior                                                                                                                                                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/axis-cgi/jpg/image.cgi`               | The latest frame as a JPEG; `resolution=WxH` scales it (16–4096 a side), `compression` 0–100 sets quality (100 − compression, default 10)                                                                                                   |
| `/axis-cgi/imagesize.cgi`               | `image width = W` and `image height = H`                                                                                                                                                                                                    |
| `/axis-cgi/mjpg/video.cgi?fps=10`       | `multipart/x-mixed-replace` JPEG stream; `fps` 1–120 or `0` for the camera's full rate, default 10, never above the camera's own rate; `streamprofile`, `resolution` and `compression` (default 10) as below; other parameters are rejected |
| `rtsp://HOST:PORT/axis-media/media.amp` | H.264 over RTSP when the simulator serves RTSP (`--rtsp-listen`, or `rtsp_listen`/`serve_with` when embedded): RTP interleaved over TCP or unicast UDP; a path prefix is accepted; the query picks the video, below                         |
| `POST /axis-cgi/streamprofile.cgi`      | `list` (all, or those named in `streamProfileName`; unknown names are error 2006) and `getSupportedVersions`; create, update and remove are error 2005                                                                                      |

MJPEG parts are encoded only when the renderer produces a new frame; a still camera repeats the bytes it already has.

### Stream profiles and video parameters

As on an Axis camera, a stream profile is a name, a description and a parameter string in the camera's URL syntax. A client names one with `streamprofile=NAME`; parameters in the same URL override the profile's, and parameters neither gives take the camera's output.

| Parameter                                  | Values                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `resolution`                               | `WxH`, even, 32–4096 × 32–2160; another shape than the output's is cut from its centre                                      |
| `fps`                                      | 1–120, or a fraction such as `25/2` (rounded up); `0` is the full rate                                                      |
| `videokeyframeinterval`                    | Frames between keyframes, 1–1023; default twice `fps`                                                                       |
| `videomaxbitrate`, `videoabrtargetbitrate` | kbit/s, 0–50000; `0` is the default budget (3 Mbit/s at 720p and above, else 1)                                             |
| `compression`                              | 0–100, default 30 on RTSP (scales the default budget: 15 lower doubles it) and 10 on MJPEG (JPEG quality 100 − compression) |
| `videocodec`                               | `h264` or `jpeg`; RTSP always sends H.264 and MJPEG JPEG                                                                    |

Other parameters (`camera`, overlay text…) are accepted on RTSP and ignored; `audio=0` or `1` picks whether the description includes the audio track (below). The defaults are `stream` (`videocodec=h264`, so exactly the output), `hq` (1920×1080, or the output if larger, at twice its budget) and `lq` (half the output's width and height at up to 15 fps). echocontroller2 asks for `stream`, `hq` and `lq`. `param.cgi` lists them read-only as `StreamProfile.S0.Name`, `.Description` and `.Parameters`, with `StreamProfile.MaxGroups`.

```sh
ffprobe 'rtsp://127.0.0.1:8554/axis-media/media.amp?streamprofile=hq'
ffprobe 'rtsp://127.0.0.1:8554/axis-media/media.amp?resolution=640x360&fps=10'
curl -X POST -d '{"apiVersion":"1.0","method":"list","params":{"streamProfileName":[]}}' http://127.0.0.1:8080/axis-cgi/streamprofile.cgi
```

A request that comes to the output (no parameters, `streamprofile=stream`, or parameters that match it) shares the output's encoder. Anything else is a variant, running only while a client holds it: the renderer derives its pictures from the frame it renders anyway (averaged down; a variant larger than the output makes the renderer draw at that size while it runs), and RTSP clients get an encoder per distinct size, rate, keyframe interval and bitrate, shared by every client asking for the same. Variants are capped (`--max-variants`, default 3, counting RTSP encoders and MJPEG sizes). Over RTSP, an unknown profile is `404 Not Found` on DESCRIBE, an invalid value `400 Bad Request`, and a full set of variants `453 Not Enough Bandwidth`; MJPEG answers 404, 400 and 503. With `--serve-output-when-busy`, a request no free slot can serve gets the output instead, as from an RTSP relay that ignores the query; with `--max-variants 0`, every request does.

### Audio

A camera given an AAC file (`--audio FILE`, `SimulatorConfig::audio`, or the app card's **Audio** row) loops it for as long as it runs and adds it to the RTSP description as a second track, `trackID=2`, as an Axis camera adds its microphone: AAC over RTP (RFC 3640, `mpeg4-generic`, `mode=AAC-hbr`, payload type 97, on the sample-rate clock), the file's frames sent unchanged, so nothing is decoded or re-encoded. It works over TCP (interleaved on channels 2–3 unless the client names others) and UDP. `audio=0` leaves the track out, as on an Axis camera; a client that sets up only the video gets video alone. MJPEG carries no audio.

The file must be AAC-LC in ADTS form (`.aac`), at any rate and channel count; anything else (an MP3, or AAC inside `.m4a`) fails the camera's start. Use 22.05 kHz or more if the stream goes through MediaMTX, which refuses AAC below that (an Axis camera's own default, 16 kHz, included); the examples are mono, 32 kHz, 48 kbit/s, a setting Axis cameras offer. The loop restarts at the file's first frame. `scripts/aac-loop.py IN OUT` makes a loop that joins without a gap from anything FFmpeg reads (the examples' `ambience.aac` were made with it); a plain `ffmpeg -i IN -ac 1 -ar 32000 -c:a aac -b:a 48k OUT.aac` works too, with a short gap of encoder padding at the join. Publishing through FFmpeg (`--rtsp`) loops the same file and encodes it again as AAC, since FFmpeg's RTSP output can't copy ADTS.

```sh
ffprobe 'rtsp://127.0.0.1:8554/axis-media/media.amp'          # h264 and aac
ffprobe 'rtsp://127.0.0.1:8554/axis-media/media.amp?audio=0'  # h264 alone
```

## Parameters

`/axis-cgi/param.cgi` (GET or POST) lists and updates the parameters the simulator keeps:

| Parameter                                                      | Values                                                        | Effect                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| `PTZ.Various.V1.MaxProportionalSpeed`                          | 1–1000                                                        | The PTZ `speed` ×10: setting either sets the other   |
| `PTZ.UserAdv.U1.QuickZoom`                                     | `true`/`false` (or `yes`/`no`), default `false`               | Stored and reported only                             |
| `PTZ.UserAdv.U1.FocusAutoType`                                 | `normal`/`assisted`, default `assisted`                       | Stored and reported only                             |
| `PTZ.Various.V1.IrCutFilter`                                   | `on`/`off`/`auto`, default `auto`                             | The IR cut filter, as `ptz.cgi?ircutfilter=` sets it |
| `PTZ.Support.S1.IrCutFilter`, `PTZ.Support.S1.AutoIrCutFilter` | `true`                                                        | Read-only                                            |
| `Network.RTSP.Port`                                            | The built-in RTSP server's port, or 554 when it isn't running | Read-only                                            |

```sh
curl 'http://127.0.0.1:8080/axis-cgi/param.cgi?action=list&group=PTZ.UserAdv.U1'
curl 'http://127.0.0.1:8080/axis-cgi/param.cgi?action=update&PTZ.Various.V1.MaxProportionalSpeed=300'
```

`group` takes a full name or a prefix, with or without `root.`; replies are `root.Name=value` lines. An update with several parameters applies all or none. As on a camera, failures are `# Error:` lines with status 200. Reset restores the defaults.

## Events

`GET /axis-cgi/wssession.cgi` returns a one-use token for `ws://HOST/vapix/ws-data-stream?wssession=TOKEN&sources=events`. Send `events:configure` with an `eventFilterList`; each request is acknowledged. A filter on `tns1:PTZController/tnsaxis:Move` gets an `events:notify` when pan, tilt or zoom starts moving (`is_moving` `"1"`) and when it stops (`"0"`), with topic `tns1:PTZController/tnsaxis:Move/Channel_1` and source `PTZConfigurationToken` `1`. A filter on `tns1:VideoSource/tnsaxis:DayNightVision` (or `tns1:VideoSource//.`) gets the current day/night state at once, as a stateful event does, then a notification whenever the IR cut filter goes in (`day` `"1"`) or comes out (`"0"`), with source `VideoSourceConfigurationToken` `1`. Other topics, such as the heartbeat, are accepted and stay silent.

## Day and night

The scene has a light level, 0 (dark) to 1 (full daylight, the default). The IR cut filter is `on` (day mode: colour, which darkens below light 0.5), `off` (night mode: monochrome near-infrared) or `auto` (the default), which switches to night below 0.2 and back to day above 0.35, so a level near the switch point doesn't flicker. At night the picture is the little ambient light there is plus the IR illuminator, which lights near surfaces brightly and falls off with distance (using the renderer's depth), with a fixed grain where the gain is high. The change is a pass over the finished frame, skipped in full daylight; a still camera keeps reusing its frame by night as by day.

```sh
curl http://127.0.0.1:8080/sim/daynight
curl -X PUT -H 'Content-Type: application/json' -d '{"light":0.05}' http://127.0.0.1:8080/sim/daynight
curl -X PUT -H 'Content-Type: application/json' -d '{"ir_cut_filter":"on","ir_light":{"enabled":false}}' http://127.0.0.1:8080/sim/daynight
curl 'http://127.0.0.1:8080/axis-cgi/com/ptz.cgi?ircutfilter=off'
curl -X POST -d '{"apiVersion":"1.0","context":"light","method":"enableLight","params":{"lightID":"led0"}}' http://127.0.0.1:8080/axis-cgi/lightcontrol.cgi
```

`/sim/daynight` (GET, or PUT/POST any of `light`, `ir_cut_filter` and `ir_light` fields) reports `day`, whether the filter is in now. The illuminator is `led0` in `POST /axis-cgi/lightcontrol.cgi`: `getLightInformation`, `getLightStatus`, `enableLight`/`disableLight` (may it be used at all; a disabled light can't be lit), `activateLight`/`deactivateLight` (on or off by hand, which ends day/night synchronisation; error 1009 while disabled), `setLightSynchronizeDayNightMode`/`getLightSynchronizeDayNightMode`, `setAutomaticIntensityMode`, `setManualIntensity`/`getManualIntensity` (0–100, used when automatic intensity is off), `getValidIntensity`, `getCurrentIntensity`, `getServiceCapabilities` and `getSupportedVersions`. Another `lightID` is error 1002. An enabled, synchronised light is lit in night mode, as it ships; this is what cams4's IR handlers drive (`ircutfilter` with `enableLight`/`disableLight`).

## Discovery

With discovery on (`--discovery`, `SimulatorConfig::discovery`), the camera advertises over Bonjour, UPnP and WS-Discovery; see the repository README. Related endpoints:

| Endpoint                     | Behavior                                                                                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /rootdesc.xml`          | The UPnP device description: friendlyName, manufacturer `AXIS`, modelName `AXIS <product>`, modelNumber, serialNumber (the MAC), UDN, presentationURL                         |
| `POST /axis-cgi/mdnssd.cgi`  | `getMdnssdInfo`, `setMdnssdConfiguration` (`enabled`, `friendlyName`, at most 48 bytes), `getSupportedVersions`; `discover` returns no devices                                |
| `POST /onvif/device_service` | GetDeviceInformation, GetSystemDateAndTime, GetScopes, GetServices, GetNetworkProtocols (HTTP and RTSP on the camera's ports); anything else is an `ActionNotSupported` fault |
| `param.cgi`                  | `Network.Bonjour.Enabled`, `Network.Bonjour.FriendlyName`, `Network.UPnP.Enabled` (`yes`/`no`)                                                                                |

## Camera model

`GET /sim/model` returns the camera model: lens, PTZ or fixed, pan and tilt limits and speeds, zoom and focus travel times, and home (see [`models/`](../../../models)). `PUT /sim/model` with a model as JSON replaces it at once; `POST /sim/model?merge=1` lays a partial model over the current one:

```sh
curl -X POST -H 'Content-Type: application/json' -d '{"tilt":{"max_degrees":20}}' 'http://127.0.0.1:8080/sim/model?merge=1'
```

An invalid model is rejected with 400 and changes nothing. A fixed camera (`"ptz": false`) rejects pan, tilt, zoom, area zoom, moves and presets with 400; focus still works. `query=limits` reports the model's bounds.

## Simulation controls and ground truth

```sh
curl -X POST http://127.0.0.1:8080/sim/reset
curl -X POST -H 'Content-Type: application/json' \
  -d '{"paused":true,"step_seconds":0}' http://127.0.0.1:8080/sim/clock
curl -X POST -H 'Content-Type: application/json' \
  -d '{"paused":true,"step_seconds":1}' http://127.0.0.1:8080/sim/clock
curl http://127.0.0.1:8080/sim/state
curl 'http://127.0.0.1:8080/sim/pixel?x=320&y=180'
curl -X POST -H 'Content-Type: application/json' \
  -d '{"paused":false}' http://127.0.0.1:8080/sim/clock
```

`/sim/state` includes commanded/actual positions, day/night state, simulation time, focus distance, frame count, rendering time and size, active renderer and quality, forward texture width (`detail_width`), last fresh frame time (`active_render_ms`), frame budget (`frame_budget_ms`), video variants running and stream queue drops. `/sim/pixel` gives the latest frame's optical-axis depth in metres and object ID (1/2/3 calibration boards, 10 fence, 100 moving vehicle). `/health` is 503 until the first frame or after encoder pipe failure. The encoder flag indicates pipe health, not a guarantee that a remote client is receiving video.

Pause freezes camera integration and scene animation, while frames continue streaming. Step advances time up to 60 seconds. Wait for the next rendered frame before inspecting pixels. Autofocus uses the most recently rendered depth; for deterministic closed-loop sequences, use frame-sized steps and wait for a frame between them. Manual-focus paused frames are repeatable. Reset returns to time zero, wide view and enabled autofocus, then resumes real-time simulation; the light level and IR settings stay as they are.
