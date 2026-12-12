# Native renderer experiments

Run from the repository root on macOS. Keep the simulator and show steady. Build before sampling.
CPU is process CPU time divided by elapsed time (100% = one core). RSS sums can count shared
pages more than once. Do not interpret them as physical memory freed.

## 1. Where to optimise

Hypothesis: the input relay chain dominates the running show's CPU and warrants a native MoQ path.
Sample the desktop process tree, separating the renderer from its helpers and the relay processes.
Count all MediaMTX and MoQ processes as an upper bound, including those needed for other duties.

Run `python3 tools/native-renderer/bench.py --pid <desktop-pid>`. In a 20 s sample with
four live H.264 inputs, one also carrying AAC, the renderer used 44.29% CPU and 771.2 MiB
median RSS, its helpers 1.10% and 562.0 MiB, all MediaMTX processes 15.54% and 322.4 MiB,
all MoQ processes 6.38% and 258.8 MiB. No Rust build was detected.
Reject the dominance hypothesis. Keep the shared input path, including RTSP and RTMP.
This does not measure the latency of direct MoQ.

## 2. Plugin contract

Hypothesis: concurrent source creations can cross-wire streams. Drive the agent's JSON-RPC
plugin directly and check each live URL and default video flag before testing mode changes.

From this directory run `pnpm install --ignore-workspace --frozen-lockfile` then
`pnpm --ignore-workspace run test:tear` with Bun on PATH. Build the agent first from the
root with `nice -n 10 cargo build --locked -j 2 -p ctv-agent --bin ctv-agent`.
Set AGENT to an absolute executable path to test another build. No network access is needed
by the plugin. It answers over pipes. The lab is isolated from the pending workspace migration.

`tear test create.tear.ts --runs 20 --seed 42` passed 20/20 (200 steps) with two stream
choices and default video. Reject cross-wiring for this sample. A deliberately wrong template
failed live-input at /props/url in one step. Replay reproduced it and --fixed passed 20/20.
Adding video=false found a real one-step live-input failure at /props/video. Replay confirmed
that the agent requested video=true for a sound-only source. Commands from the lab directory
with node_modules/.bin on PATH (use the original plugin for the second replay):

```sh
tear test create.tear.ts --test native-create --plant-bug --replay tpbt1_VFBCVAEBAAAAAAAAACoBAAACAAAAAQACAHr9t5g
tear test create.tear.ts --test native-create --replay tpbt1_VFBCVAEBKF0RD4F5daIBAAMEAAAAAQACAFuahBw --twice
```

## 3. Player lifetime

Hypothesis: changing only source dimensions causes needless live player replacement. Test
a resize, a stream switch and a video mode switch against a fresh handle. A resize should
keep the exact input. Both switches must ask the runtime to replace it.

The baseline failed retain-player, shrinking four steps to one resize with video=true.
`tear test update.tear.ts --test native-update --replay tpbt1_VFBCVAEBKF0RD4F5daIBAAAGAAAAAQACANBNcns --twice`
reproduced recreate=true. Keep the stream UUID and video mode as the player identity.
The pinned runtime compares live input props again before applying an update.

## 4. Iteration and playback

Hypothesis: linking only the output crate's plugin example shortens warm iterations. Compare
a build after a source edit with the full agent and avoid rebuilding Vignette. Use the same
entry point before and after the change. Hypothesis: avoiding player churn improves delivered
source FPS under repeated dimension changes, and sound-only playback reduces decoder work.

The first example build took 11.48 s. After the same plugin edit the example took 1.34 s and
the full debug agent took 6.91 s. Keep the small link target for development. Both use the
existing incremental target directory. The full link warned about the size of __eh_frame.

```sh
nice -n 10 cargo build --locked -j 2 -p ctv-agent-output --example native_source
export AGENT="$PWD/target/debug/examples/native_source"
(cd tools/native-renderer && pnpm --ignore-workspace run test:tear)
```

For the playback comparison, copy that example before editing and use --plugin to alternate
builds. Pass an active stream UUID with --stream. The default template reads the programme
server's input on port 19350. To isolate the player from variations between cameras, the
following reads the composed local programme as a single input. It adds a reader, never a
publisher. The UUID is only a query parameter here. The harness encodes to a temporary MP4
and removes it on exit. Use --mode steady, resize (one size change per second) or sound.

```sh
python3 tools/native-renderer/bench.py --runtime target/vignette-native/*/vignette-native.app/Contents/MacOS/vignette-native \
  --stream 00000000-0000-0000-0000-000000000000 --seconds 12 --mode resize \
  --template 'rtmp://127.0.0.1:19350/show/program?bench={streamId}'
```

Discarded the first camera comparison. FFmpeg reported missing codec parameters and the
source could show zero FPS through warmup even with the output encoding at 30 FPS.
The harness now requires positive picture FPS during video warmup. The audible count
measures routed channels, not the amplitude of the resulting sound.

## 5. Missing track

Hypothesis: disabling picture decoding on an H.264-only camera can leave no selected
decoder. In the pinned Vignette player this skips reading packets and repeatedly checks
an empty queue. With --mode sound on a real video-only input, CPU reached 102.1% of a
core (78.53% average over 8 s including startup), even with 29.98 encoded FPS and no
dropped frames. Reject unconditional sound-only decoding on this runtime.
