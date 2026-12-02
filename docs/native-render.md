# Rendering an output natively

An output's programme is rendered by OBS, or, experimentally, by vignette's native runtime (`vignette-native`), which
composites, mixes and encodes the show itself. The output's `render` says which: `obs` (the default) or `native`.
Everything around the renderer stays the same either way.

```
              studio API                          output agent
 output.render ─▶ deviceConfiguration v5 ─▶ obs key (output/obs/runtime.ts)
                  obs.output.render           ├─ program MediaMTX: show/program ─▶ forwards, previews, offline segment
                                              ├─ input relays: inputs/<streamId>, on demand
                                              ├─ reports: program:<id>, recorder:<id>, forward:…, preview:…
                                              └─ renderer (output/renderer.ts)
                                                   obs     OBS + profile + watchdog (obs/obs-renderer.ts)
                                                   native  vignette-native via nativeTarget (native/renderer.ts)
            show key (output/show/runtime.ts) ─▶ renderer.follow(show stream)
```

## What changes with `native`

- **No OBS.** The agent runs `vignette-native` as its child, through `@strangecyan/vignette/native`'s `nativeTarget`.
  The agent tells it the encoding (the output's size, frame rate, bitrate and keyframe interval, with 160 kb/s AAC as
  OBS's profile has it). It streams the programme by RTMP to the program MediaMTX's `show/program`, as OBS does. The
  path, its forwards, its previews and its offline segment are unchanged.
- **Recording** is the runtime's own: a recorder of kind `obs` (the renderer's own recording) has the runtime write
  fragmented MP4 files into the recorder's directory, a new one each time it starts. It starts and stops with the
  recorder, without a restart.
- **Following the show** is the runtime itself following the show's stream. The show key hands it the stream; when the
  show goes, the runtime is started afresh, showing nothing. There is no scene to restore after a crash: the runtime
  renders the show's active scene.
- **Crashes**: `nativeTarget` starts the runtime again whenever it exits, or stops reporting for three statistics
  intervals, and replays the configuration, the setup and the latest update. The programme's path plays its offline
  segment meanwhile, as it does while OBS restarts.
- **Reports**: the runtime's statistics (every 5 s) feed the same metrics as OBS's `GetStats`. These are frame rate,
  frames skipped rendering (`lateFrames`) and encoding (`droppedFrames`), the stream's congestion (its queue's fill) and
  reconnecting, and the recording's state and size. They keep their names (`obs.fps`, …).
- **Only a show drives it.** `native` under `external` control is refused: by the API (400 for a body asking for both,
  409 for a change that would make it so) and by the database (`output_external_obs`). Nothing is reported for
  `organisations.outputs.control`.
- **Platforms**: the native runtime runs on macOS, Windows and Linux, where OBS runs on macOS and Windows only.

## `ctv-stream`

Both renderers play the show's streams with one plugin, `apps/agent/ctv-stream`, a Rust executable speaking vignette's
process plugin protocol. The runtime tells it which it is running under (`VIGNETTE_PLUGIN_TARGET`):

- Under OBS, it makes the media source the JavaScript plugin made before.
- Under the native runtime, it names a `live` input on the same path.

The agent passes it `CTV_INPUT_URL`, the input path's template (`rtmp://127.0.0.1:<port>/inputs/{streamId}`), through
the runtime's environment. The show is followed again when the template changes, as it does when the program MediaMTX
moves port. The agent finds the plugin at `ctvStream` in its configuration, else `CTV_STREAM_PLUGIN`, else
`ctv-stream` on the `PATH`.

## Versions

- The studio API serves `organisations.outputs.{list,create,get,update}` v3 with `render`; v1 and v2 leave it out.
  `deviceConfiguration.get` v5 gives `obs.output.render`. An agent that asks for an earlier version is told nothing
  of it, and runs OBS whatever the output says.
- The agent's own `system.get` and `system.spec` v4 say `render`; earlier versions leave it out.

## Not done yet

- **A pinned release of the runtime.** The agent takes the executable from `nativeRuntime` in its configuration, or
  `VIGNETTE_NATIVE_BINARY`. vignette's native workflow publishes each platform's archive and checksum with its
  releases. Once one is published, pin it in `binaries/` as OBS is, and install it with the binary store.
- **Shipping `ctv-stream` with the agent**: building it per platform in CI, and putting it beside the agent in the
  desktop app and the Docker image. It depends on vignette's crates by git until they are published. Its `Cargo.lock`
  is committed once it builds without local patches.
- **vignette 4.** This needs vignette's unreleased native runtime branch. The workspace links it locally
  (`pnpm-workspace.yaml`'s override, in a commit of its own that must not merge).
