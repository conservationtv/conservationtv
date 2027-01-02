# Native renderer experiments

Run from the repository root on macOS. Keep the simulator and show steady. Build before sampling.
CPU is process CPU time divided by elapsed time (100% = one core). RSS sums can count shared
pages more than once. Do not interpret them as physical memory freed.

## Current paired build

Use the agent with [Vignette 5.0.0](https://github.com/changesbyjames/vignette/releases/tag/v5.0.0). The renderer is 4.0's;
5.0 changes how streams are followed. The macOS runtime is signed with the Developer ID and notarized.
It includes the tested changes through `a253bf2d`, the nested macOS bundle fix and the ring TLS provider.
The agent installs the runtime on demand. For the standalone lab tools, set `AGENT_VIGNETTE_NATIVE` to
the executable in a verified release archive. H.264 remains the default. Use `AGENT_NATIVE_VIDEO_CODEC=hevc`
only with compatible destinations. The earlier experiments below identify their original builds.

- [Building the pair](#using-the-paired-builds)
- [Browser scaling](#24-scaling-many-transparent-overlays) and [Windows results](#27-windows-portability)
- [Live programme harness](#35-sustained-programme-output) and [known preview limitation](#37-preview-joins-at-the-standby-transition)
- [Browser timing](#39-chromium-scheduling) and [final verification](#41-final-paired-verification)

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
Set AGENT to an absolute executable path to test another build. The layer model additionally
needs AGENT_VIGNETTE_NATIVE set to the native executable or the local build at
`target/native-lab/vignette-native.app/Contents/MacOS/vignette-native`. No network access is needed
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
python3 tools/native-renderer/bench.py --runtime target/vignette-native/vignette-native-5.0.0-aarch64-apple-darwin/vignette-native.app/Contents/MacOS/vignette-native \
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

## 6. Before and after on the programme feed

The full debug agent passed both models (100/100 each, 1,000 steps each). For playback,
the same release Vignette on Apple M4 read the live programme with both example builds.
One 12 s sample per case after 6 s warmup, 720p30 VideoToolbox, no Rust builds.

| Case                      | Camera FPS¹ | Encoded FPS | Renderer CPU | Median RSS MiB |
| ------------------------- | ----------: | ----------: | -----------: | -------------: |
| Resize, original          |        3.29 |       29.98 |       22.70% |          205.0 |
| Resize, reuse             |       29.90 |       29.97 |       40.09% |          249.9 |
| Sound, original           |       29.97 |       30.03 |       39.42% |          247.7 |
| Sound, audio decoder only |           0 |       29.91 |       18.96% |          192.2 |

¹ Mean of the per-interval presentation rates. All four runs reported zero late frames,
dropped frames and audio drops. The original player lost pictures in ten of twelve resize
intervals despite maintaining output FPS. Keep reuse for continuity. It costs more CPU and
resident memory here because it actually presents the pictures. Keep sound-only playback
together with the Vignette missing-track fix. These are targeted stress cases, not predictions
of whole-show savings.

## 7. Failure recovery

Hypothesis: rejecting a bad update or a switch might leave an old handle corrupted. Probe
the same handle after each operation. After disposal no update should succeed. The plugin
serialises operations on a handle. Overlap requests across independent handles.

The recovery model sends concurrent requests to the same handle and uses an idempotent
update as a probe. The update model checks disposal on independent handles. Reject the
corruption hypothesis for these sequences. The three models passed 100/100 each (3,000
steps total) with the full debug agent. Both real failure tokens now pass. The deliberately
bad template still fails. The new checks are reject-invalid, request-replacement,
original-still-readable and disposed-handle-rejected.

### Wider rounds

Hypothesis: three concurrent requests might expose lost replies or misrouted handles.
Tear 0.3.1 refused CLI concurrency 3 against a declared width of 2 (host protocol error).
After setting the width in each declaration, `tear test --seed 10 --runs 200` against the
example passed 200/200 per model (6,000 steps total). Keep width 3. Both original failures
still replay with the old plugin and pass with the new one. No shadow state was needed.

## 8. Rebuilt runtime

Hypothesis: returning StreamNotFound when neither decoder exists lets the live player's
existing reconnect delay prevent a busy loop while retaining sound when AAC is available.
Repeat the silent camera case and compare programme playback with the same plugin. Use
--check-audio to decode the temporary recording with FFmpeg after measurement, excluding
warmup. Compare the signed 16-bit peak with a known tone and silence.

With the new runtime (Vignette 4b51585a), the same video-only camera used 11.52% CPU
and 183.8 MiB median RSS over 8 s, with 29.92 encoded FPS and zero audio peak. Keep the
missing-stream guard. The live programme in sound mode used 18.31% CPU at 30.01 encoded
FPS. Its peak was just 2, also seen with video, so it was too quiet to validate audible
content. A 440 Hz AAC tone with H.264 video produced a peak of 4,244 with zero picture
FPS. The first 12 s camera run hit the harness shutdown timeout and was discarded.

## 9. Bounded shutdown

Hypothesis: the RPC writer keeps the plugin pipe open for the whole 5 s plugin grace
period. An empty run (close stdin after hello) exited in 1.93 s without the plugin and
6.93 s with it. Tokio Unix child pipe shutdown is a no-op until the writer is dropped.
An FFmpeg probe can independently block the player join. Compare a server that accepts
a connection and sends no media, then repeat against the rebuilt runtime.

The stalled-input probe is reproducible without a camera. It opens a loopback listener,
keeps the TCP connection queued without sending bytes and checks for that connection on
exit. With Vignette 4b51585a the renderer failed to exit within the 10 s harness timeout.
For the RPC path, a direct Rust probe against the rebuilt release library started 16
unanswered calls with each of two duplex pipe capacities (1 and 4096 bytes). Both closed
within the two-second deadline, released all callers, delivered EOF, tolerated a second
close and rejected a subsequent call.

```sh
export AGENT_VIGNETTE_NATIVE="$PWD/target/native-lab/vignette-native.app/Contents/MacOS/vignette-native"
python3 tools/native-renderer/bench.py --stall --seconds 3
```

Keep both fixes. With the same plugin and no layers, shutdown took 1.928 s after
Vignette cb982004 and fc0e8498. The stalled probe shut down in 2.014 s, inside the
agent's 5 s grace period. The shared RPC change also affects OBS process plugins.
All 66 Rust checks passed across vignette-native, vignette-target and vignette-obs.
The local release rebuild took 11.44 s with two jobs. No compilation during measurement.

Final paired run at fc0e8498: 29.86 source FPS and 30.02 encoded FPS during resizes,
12.15% CPU for the video-only camera in sound mode, and a peak of 4,222 for the tone.
Shutdown took 1.99–2.10 s across these cases. All three plus the stalled input reported
zero late frames, dropped frames and audio drops. The full debug agent also passed
100/100 per Tear model at width 3.

## Using the paired builds

For a released pair, follow the [agent installation instructions](../../docs/rust-agent.md#the-native-renderer).
For local development, run the build below from a Vignette checkout at the `v5.0.0` tag.
The old executable can spin on a video-only camera used for sound.

```sh
nice -n 10 cargo build --locked --release -j 2 -p vignette-native --bins
target/release/vignette-native-bundle
export AGENT_VIGNETTE_NATIVE="$PWD/target/release/vignette-native.app/Contents/MacOS/vignette-native"
```

The locally built app uses Homebrew FFmpeg. A distributable desktop build still needs
Vignette's packaged runtime with its bundled libraries. The local experiment leaves the
original unpacked distribution and the running desktop app in place.

## 10. Residual shutdown and steady cost

Hypotheses: the embedded web engine accounts for most of the remaining empty-show
shutdown delay. Separately, avoidable CPU work in the native frame path may limit
steady throughput. Compare empty control runs with web enabled and disabled, then
sample the existing renderer's call stacks outside timed trials.

Empty control runs after hello took 1.946 and 0.929 s with web enabled and 1.009 and
1.006 s with --no-web. Reject the web-only explanation. The reporter retains a sender
and can skip its completion check when the last watch closes. A five-second stack sample
of the live renderer found memory copies in the upload, compositor and encoder paths.
FFmpeg Video::clone also copies every decoded picture before a second copy into YUV
planes. Use a repeatable 1080p30 test pattern and tone alongside the real programme.

The layer-exit model sends eight stack changes, restores two layers, closes stdin
and checks final-layer-disposed for both. Five baseline trials passed. Omitting the
last layer failed. A replay initially diverged on the retired default layer, whose
last observed state can vary. Restricting observations to the two final layers made
the planted failure repeatable. The rebuilt reporter passed 100/100 runs (1,000 steps).
From this directory, with the rebuilt binary in AGENT_VIGNETTE_NATIVE:

```sh
tear test layers.tear.ts --runs 100 --seed 42
tear test layers.tear.ts --test layer-exit --plant-bug --replay tpbt1_VFBCVAEBAAAAAAAAACoKAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAEAAAAAAAABAAAAAKrY8UI
```

Keep direct layer watches. The reporter identifies subscriptions by channel and
drains them on close. Shutdown was 0.958 and 0.930 s with web enabled and 0.004 and
0.002 s without. No change to web support or the timeout safeguard.

## 11. Decoded frame ownership

Hypothesis: transferring decoded pictures to the queue and borrowing their planes for
upload will reduce CPU without reducing source FPS or changing colours. First baseline
with a 1920×1080 30 Hz H.264 testsrc2 and AAC tone, 720p30 output, 12 s after 6 s warmup:
42.95% renderer CPU, 243.5 MiB median RSS and 30.00 encoded FPS. Compare alternating
builds with matching inputs. Check colour separately with known bars.

Reproduce the synthetic inputs with FFmpeg before timing. These are local files
opened by the same live player. They isolate decoding and upload from relay jitter.
Run the following from the repository root, with AGENT_VIGNETTE_NATIVE pointing to
one build at a time. The RGB and audio checks run after the measured process exits.

```sh
media="$PWD/target/native-lab/media"
mkdir -p "$media"
pattern=00000000-0000-0000-0000-000000000000
bars=11111111-1111-4111-8111-111111111111
red=22222222-2222-4222-8222-222222222222
blue=33333333-3333-4333-8333-333333333333
generate_native_input() {
  ffmpeg -n -v error -f lavfi -i "${1}:rate=30" -f lavfi -i sine=frequency=440:sample_rate=48000 \
    -t "$2" -c:v libx264 -threads 2 -preset ultrafast -g "$3" -colorspace "$4" -c:a aac "$media/$5.mp4"
}
generate_native_input testsrc2=size=1920x1080 32 30 bt709 "$pattern"
generate_native_input smptebars=size=962x542 22 15 smpte170m "$bars"
generate_native_input color=c=red:size=962x542 22 15 smpte170m "$red"
generate_native_input color=c=blue:size=962x542 22 15 smpte170m "$blue"
measure_native_input() {
  python3 tools/native-renderer/bench.py --template "$media/{streamId}.mp4" --check-audio "$@"
}
measure_native_input --stream "$pattern" --seconds 12
measure_native_input --stream "$bars" --check-picture --seconds 5
measure_native_input --stream "$red" --alternate "$blue" --check-picture --seconds 8
```

A first candidate run missed the warmup gate and was discarded. The repeat with
verbose statistics reached the gate. Repeat both measurements with --grid to run
four independent decoders in a 2×2 layout. The same pattern plays in each tile,
with one audio route. sourceFps is the sum across players (120 FPS target here).
This is a controlled stress case. It does not measure browser painting or network
delivery.

The one-player comparison ran in baseline, candidate, candidate, baseline order. CPU
samples were 41.55%, 41.02%, 40.75% and 40.37% of one core. Mean CPU was essentially
unchanged (40.96% vs 40.89%). Mean of the two median RSS values fell from 242.0 to
237.9 MiB. Each run encoded 29.97–30.00 FPS with zero late frames and zero drops.

In the 962×542 BT.601 bars case, seven upper-row RGB locations sampled four times
per second for five seconds matched the original build exactly. The alternating
input test showed the expected blue/red order through all eight changes, with no
old colour in the sampled frames after a switch. Half the samples were black
while reopening the player. Check this against the original before attributing it
to the new path.

The original build produced the identical 32 samples (two black then two expected
colour samples each second). Reject a new stale-frame regression for these cases.
The synthetic hard cut has no Pending hold and does not establish the live show's
switch time.

| Four players       | Baseline 1 | Candidate 1 | Candidate 2 | Baseline 2 |
| ------------------ | ---------: | ----------: | ----------: | ---------: |
| CPU, % of one core |      60.89 |       59.66 |       63.74 |      63.29 |
| Median RSS, MiB    |      408.3 |       410.6 |       405.6 |      414.8 |
| Total source FPS   |     120.08 |      120.02 |      119.90 |     120.03 |
| Encoded FPS        |      29.96 |       29.93 |       29.97 |      29.98 |

All four runs reported zero late frames, dropped frames and audio drops. Mean CPU
changed from 62.09% to 61.70%, within run-to-run variation. Mean median RSS went
from 411.55 to 408.10 MiB. The first live programme replay with the candidate
reported 470.2 MiB, above the earlier measurement. Repeat against both builds to
check whether the difference follows the change.

The baseline live runs used 252.7 and 253.6 MiB. A repeat candidate used 258.4 MiB.
The high sample did not repeat, but the live measurements do not support claiming
a memory saving. To test whether copy costs emerge at higher resolution, repeat at
3840×2160 with a simple moving H.264 source and the same output. Keep the frame
rework only if there is a practical benefit.

```sh
uhd=44444444-4444-4444-8444-444444444444
generate_native_input testsrc2=size=3840x2160 25 30 bt709 "$uhd"
measure_native_input --stream "$uhd" --seconds 8
```

Keep the ownership change for high-resolution sources. With one 4K input, renderer
CPU was 50.52%, 46.69%, 46.67%, 49.47% (same baseline/candidate/candidate/baseline
order). That is a 6.6% relative reduction, from 50.00% to 46.68% of a core.
Median RSS averaged 394.1 vs 383.9 MiB. Source FPS stayed between 29.91 and 29.98,
with no late frames, dropped frames or audio drops. This was 4K input scaled to a
720p output. The change eliminates two application copies for planar 4:2:0.
wgpu still copies into staging. The fallback for other pixel formats remains.

The local lab bundle now contains Vignette e6f30567, including the reporter change
8a69c668. Its previous version is under target/native-lab/pre-reporter. Incremental
release builds took 7.35 and 6.13 seconds respectively for the reporter and frame
changes. Native Cargo tests passed (27), Clippy passed, and the final paired build
passed 100/100 runs of each of the four Tear models, 4,000 steps in total.

## 12. Scaling browser layers

Hypothesis. Four independently animated browser overlays will keep painting
at roughly their visible rate when three are hidden but kept alive. Compare
one, four and eight local pages, static and moving content, repeated placements,
and separate show layers. Measure the whole process tree after warmup with the
same recording output. Check each page in the recorded frames after timing.
This isolates offscreen Chromium from network delivery and the running show.

### Unexpected startup behaviour

Hypothesis. Multiple layer setups race to start one pipeline each. The first
four-layer trial delivered 30 marker changes/s per page but had three reports
per second, each taking and resetting the same source counters. The first run
is invalid for comparing steady costs. Try changing the output size after
simultaneous setups. Once the new size appears, a subsequent report for the
previous size would prove the old pipeline is still running. Run this Tear
probe without Chromium or a recording to isolate the programme from the pages.

The one-pipeline model uses the single control reader and lets the runtime fan out
one setup burst to independent layer kernels. The single-layer control passed 3/3
(seed 42, --weight stack=0). Intentionally configuring the old size again failed
current-output-width at step two, 480 expected and 320 observed. Its replay
reproduced and --fixed passed 2/2 single-layer trials. Without the planted bug,
four layers and a resize to 240 produced a 320 report after 240 was already live.
Replay reproduced the failure. The runtime is an external process, so the token
controls the inputs and does not schedule its threads.

```sh
cd tools/native-renderer
export PATH="$PWD/node_modules/.bin:$PATH"
tear test pipeline.tear.ts --test one-pipeline --plant-bug --replay tpbt1_VFBCVAEDAAAAAAAAACoCAAAEAAAAAAABAgAAAACGbMgk --twice
tear test pipeline.tear.ts --test one-pipeline --replay tpbt1_VFBCVAEBKF0RD4F5daICAAIEAAAAAAAAAgAAAAD1tM-q --twice
```

Accept the startup hypothesis. Checking and assigning the pipeline in separate
critical sections lets the losing pipeline's thread handles be dropped without
stopping its workers. Use --serial-start to wait for the first pipeline in
controlled browser comparisons on this build. Reject overlapping stats intervals.

One hidden/reveal trial ended on a black picture when closing stdin with
recording still active. The renderer detaches layers during shutdown. Stop
the recording through configure first and wait for the outputs update, then
shut down. This keeps the reveal check strict through the last recorded frame.

The six-second comparisons with serial startup confirmed that hidden pages
paint just as often as visible ones. At one, four and eight visible pages
the tree used 28.56%, 60.57% and 77.85% of one core. With four or eight
pages but only one visible, it used 51.03% and 56.63%. Each hidden page
still reported 30.01–30.03 FPS. All pages returned on reveal. All five runs
had zero late and dropped frames. The encoded marker changed 23.76–30 times/s
on visible pages, so 30 FPS at the source and encoder alone does not prove
every paint made it to the recording.

## 13. Pipeline ownership

Hypothesis. Serialising the full pipeline lifetime under one owner will
eliminate old-size reports and orphaned workers on a burst of setups.
No worker needs that lock to draw, mix, encode, publish or finish. Replay
the failing sequence and compare simultaneous launches with serial startup.

Keep Vignette cee44124. The previous failure replay passed with 240 after
the change. A further 12/12 trials passed (36 steps, --seed 42). Four
animated overlays used 58.57% with simultaneous setup vs 59.28% staggered.
The reports no longer overlapped. Each page reported 29.90–30.09 FPS and
changed markers 27.99–30 times/s in the recording. An eight-layer run over
the local 1080p H.264 test file encoded 29.96 FPS with all markers moving.
There were no late or dropped frames. The local incremental release build
took 8.23 s. All 27 native checks, rustfmt and Clippy passed.

```sh
python3 -B tools/native-renderer/pages.py --count 4 --seconds 6
python3 -B tools/native-renderer/pages.py --count 4 --seconds 6 --serial-start
python3 -B tools/native-renderer/pages.py --count 8 --seconds 6 --video target/native-lab/media/00000000-0000-0000-0000-000000000000.mp4
```

## 14. Browser source lifetime

Hypothesis. Two layers that use the same source ID can leak a previous picture
into a later snapshot when visibility, viewport, URL and shutdown policy change
in quick succession. Exercise both real pages through the control protocol,
wait for settled revisions, then sample the final encoded colours. Keep the
browser model separate from the default Tear command so launching Chromium
is always explicit.

With the pipeline change, one page placed four times used 35.69% of a core
vs 62.95% for four independent tiled pages, each at 640×360. Reuse a declared
source when the content, state and audio really are shared. Automatically
merging equal URLs would change independent page state. Eight static full-size
overlays settled to zero paints each and 12.52% tree CPU. Animated, visible
pages and hidden animations are separate opportunities.

A first run found two recording files on trial two. Tear retained the previous
trial's directory. Give each trial a fresh cache and recording directory, and
remove both after exit. The former failure passed on replay twice. Four seed-42
runs passed (32 steps). The planted same-url host failed separate-browser-pictures
on the right slot, red instead of blue.

Replaying the planted case reproduced the failure, and --fixed returned
red/blue. Another 10/10 trials (80 steps, seed 713) passed on cee44124.
Reject persistent picture crossover for this sample. This checks the last
three frames after five intervals of encoding. It does not cover the first
frame on reveal.

```sh
cd tools/native-renderer
export PATH="$PWD/node_modules/.bin:$PATH"
pnpm --ignore-workspace run test:tear:pages
tear test pages.tear.ts --test browser-layers --plant-bug --replay tpbt1_VFBCVAEDAAAAAAAAACoIAAEGAAAAAAABBgAAAAAAAAYAAAAAAAAGAAAAAAAEBgAAAAAAAAYAAAAAAAEGAAAAAAAAAgAAAABomSKM --twice
tear test pages.tear.ts --test browser-layers --fixed --replay tpbt1_VFBCVAEDAAAAAAAAACoIAAEGAAAAAAABBgAAAAAAAAYAAAAAAAAGAAAAAAAEBgAAAAAAAAYAAAAAAAEGAAAAAAAAAgAAAABomSKM --twice
```

## 15. Retaining hidden pages

Hypothesis. Telling offscreen Chromium when a page is hidden will suppress
hidden animations and texture imports while preserving the page instance.
On reveal the original picture should be available immediately and the
animation should resume. A hidden navigation must not flash the obsolete
picture. Check static content, explicit shutdown, audio-only routing and
the recorded sound before, during and after hiding. Compare CPU and RSS
with cee44124, alternating the two builds after compilation.

The first visibility implementation reduced eight-page CPU with one visible
from 80.24/66.73 to 29.80/32.94% and stopped all seven hidden paint streams.
That is 73.49 to 31.37% on average, with summed median RSS 798.3 to 800.7 MiB.
All retained pages resumed. The visible tone peak changed from 3284 to 0 to 3283. Audio-only routing kept it above 3280. The retained page returned in
the first frame without a reload. Explicit shutdown reopened it two frames
later. A silent page with a URL change flashed the previous URL for one frame
in both the static and animated trials. Baseline did not. A sounding page
still delivered 30 paints/s while hidden. Reject this first implementation.

Hypothesis. Warming a replacement document before suspending it can avoid
stale pictures. Gate paint imports independently so Chromium's exceptions for
audio do not copy hidden textures. Recheck first frames and audio after the
4K measurements.

Keep Vignette f72a002a. Gate software and accelerated callbacks, resume a
hidden document for a new picture once loading finishes, and invalidate
on reveal. The silent static and animated URL switches and the sounding
static switch had no stale or missing frame at the cut. The sounding page
stopped presenting while hidden, its audio peaked at 3284/0/3283, and the
audio-only route stayed audible (3283/3283/3281). Closing instead of retaining
the page took two frames on reveal. One first launch missed the three-second
gate and was discarded. Wait up to ten seconds for the first paint and
output report now. The browser Tear model passed 10/10 more trials (80
steps, seed 42). Expect Chromium visibility events on retained hidden pages.
An audio-only route still counts as shown, as required by the kernel.

```sh
python3 -B tools/native-renderer/pages.py --count 8 --visible 1
python3 -B tools/native-renderer/pages.py --lifecycle --seconds 3
python3 -B tools/native-renderer/pages.py --lifecycle --seconds 3 --navigate --static --silent
python3 -B tools/native-renderer/pages.py --lifecycle --seconds 3 --audio-only
python3 -B tools/native-renderer/pages.py --lifecycle --seconds 3 --shutdown
```

## 16. Browser capacity at 4K60

Hypothesis. Offscreen paint and import costs will limit visible motion before
the encoder misses its target. Use a 3840×2160 canvas, 60 Hz, full-size
transparent viewports in separate layers and a 35 Mb/s H.264 recording.
Start with no page, increase the count geometrically, then repeat around
the first sustained slowdown. Track encoder FPS, late frames, per-page
paint rates, actual marker changes per second from encoded timestamps, CPU
and summed median RSS. Separate static and animated overlays, and compare
with and without decoded video. Treat <57 encoded FPS or >1% late or lost
frames as a missed 60 Hz target. Look for visible animation degradation
separately even when the encoder keeps up.

First finding. Even with zero overlays, the compositor ran at 59.98 FPS and
the VideoToolbox encoder at 46.85 FPS. Twelve video frames and four audio
blocks were dropped over 7.23 seconds. Renderer peak RSS was 1,997.2 MiB.
An MP4 can contain a smooth 60 FPS prefix while the encoder is falling
behind. Removing the recording output stops consuming that backlog. Do not
use the recorded prefix to infer sustainable throughput.

Hypothesis. The hardware encoder's throughput under the current concurrent
show and simulator load limits 4K60. Run a black-frame FFmpeg control with
matching NV12, H.264 profile, no B frames, GOP, bitrate and realtime options
without Vignette or browser layers. Compare speed priority and bitrate before
changing the encoder. Also isolate browser painting with the same 4K60 canvas
without a live sink and measure an end-to-end lower-resolution control.

With 300 NV12 black frames in standalone FFmpeg, the four wall times were
6.560 s at 35 Mb/s, 6.533 with -prio_speed 1, 6.542 at 6 Mb/s and 6.529
at 35 Mb/s again. All four reported 46 FPS with the other software running.
Reject bitrate and speed priority as sufficient fixes. These are throughput
measurements under the concurrent load, not a hardware specification.

```sh
ffmpeg -nostdin -hide_banner -benchmark -nostats -f lavfi -i 'color=black:size=3840x2160:rate=60,format=nv12' \
  -frames:v 300 -an -c:v h264_videotoolbox -profile:v high -bf 0 -realtime 1 -g 120 -b:v 35M -f null -
```

Without encoding and readback, one, two, four and six animated full-size
pages painted about 60 times/s each, with tree CPU of 47.52%, 57.38%,
77.04% and 102.03%. Eight pages timed out on shutdown twice, with a
helper process change during the recorded test. Discard these as capacity
samples. Hypothesis. Large batches of expensive paint callbacks can starve
the main thread's control and shutdown work. Sample a slow exit before
choosing a remedy.

The eight-page diagnostic on cee44124 reported about 23–32 paints per
second per page while the compositor still drew 60 frames/s. Every layer
reported disposed. In a macOS sample taken four seconds into shutdown,
413 of 421 main thread samples were inside accelerated paint and 331 inside
the synchronous GPU copy wait. The main thread was still inside CEF's
message loop and had not handled the queued close commands. This run had
no encoder or output. Review command delivery and per-paint costs separately.

## 17. Encoder pressure

Hypothesis. Limit outstanding video to three frames, including work in the
encoder, and skip CPU readback when it has no room. This should protect the
shared channel for audio, keep the original video timestamps and reduce
queue memory from GiB to tens of MiB even if throughput does not improve.
Verify at 4K60 with a browser-generated tone, and at sustainable frame rates.

Keep Vignette 229dd11a. In alternating ten-second runs of one animated
4K60 page with Web Audio, encoder throughput was lower than the earlier
control (29.55–31.77 FPS). Another VideoToolbox encoder process was active.
Compare only inside the group. Per-run renderer RSS is the median.

| Build    | Renderer MiB | Encoded FPS | Video drops | Audio drops | AAC gaps over 32 ms |
| -------- | -----------: | ----------: | ----------: | ----------: | ------------------: |
| Original |       1991.5 |       29.55 |         291 |         221 |                  52 |
| Bounded  |        333.2 |       30.64 |         272 |           0 |                   1 |
| Bounded  |        323.5 |       31.77 |         289 |           0 |                   0 |
| Original |       2005.1 |       30.45 |         280 |         217 |                  56 |

The original recordings were 4.59 and 4.09 seconds shorter than the time
between the first open report and requesting stop. Both bounded recordings
covered that interval. This is a backlog indicator, not end-to-end latency.
One candidate still had a 683 ms audio timestamp gap. Add gap position to the
harness. Five follow-up runs found no gaps over 32 ms after warmup, no
silent 50 ms windows and zero audio drops. Four had a gap from PTS zero
(296–505 ms). The muxer currently discards audio before the first keyframe.
Investigate startup separately. With four layers, 720p30, 1080p60 and 4K30
ran at 29.97, 59.93 and 29.99 encoded FPS with zero late or dropped frames.
4K60 ran at 28.29, with 23 late frames and 264 video drops. Preserve original
timestamps when skipping work. The queue change does not make the encoder
keep up with 60 Hz.

```sh
python3 -B tools/native-renderer/pages.py --format 2160p60 --count 1 --tone --seconds 10
python3 -B tools/native-renderer/pages.py --format 2160p60 --count 4 --tone --seconds 9
python3 -B tools/native-renderer/pages.py --format 2160p60 --count 6 --render-only --seconds 6
```

## 18. Busy browser control

Hypothesis. If the CEF paint callback can see a page's retirement and
queued control work immediately, it can stop admitting expensive imports
long enough for the pump to return. Invalidate any skipped live page
after processing the commands so a static repaint cannot be lost. Recheck
a busy stack at shutdown and during a hide/reveal cut. Keep the actual
texture-copy experiment separate.

Keep Vignette 1db4b599. Six, seven, eight and ten fully animated 4K60
viewports shut down in 0.96–0.98 seconds without a sink. With eight,
hiding seven reduced those to zero paints and the remaining page ran at
59.96 Hz. With all eight and recording plus tone, shutdown took 1.13 seconds
and the eight encoded identity checks passed. The pages reported 35–37
paints/s each, but only 9–11 marker changes/s made it to the recording.
Even the no-sink runs varied with concurrent GPU load, with six pages at
about 42 paints/s this time. Control responsiveness and page motion need
separate checks.

The harness rejects Rust builds and process turnover. On macOS, ignore a
transient zero-time, zero-RSS `<defunct>` entry when no live PID changed.
Report added and lost processes on failure. Only the first stats interval
may predate the timer. Allow rounding of subsequent interval lengths.

## 19. Partial browser paints

Hypothesis. An animated patch on an otherwise transparent page can reuse
the last complete texture. Check what damage and frame sequence CEF reports
before trying a smaller copy. Test against the full import on the same
machine, including eight visible 4K60 pages. Verify the cleared region,
translucent overlap, changing content, initial frames, navigation, resize,
and recovery after skipped paints. A full-screen animation must still work.

Keep Vignette a3e4e07b. At 4K the two-layer probe supplied one
480×432 dirty rectangle per page (2.5% of the surface) after a full paint.
Use the previous owned texture only for a single in-bounds rectangle up
to a quarter of the surface and a consecutive capture of the same size
and format on macOS. Copy the bytes under a read lock into wgpu staging
memory during the callback. No CEF surface escapes it. Use the existing
complete import on gaps, skipped paints, large changes and any uncertainty.
The final code releases the read lock as soon as staging has copied the bytes.

Eight animated 3840×2160 pages at 60 Hz, seven-second samples in ABBA order.
CPU covers the whole process tree. Marker rate is the mean number of colour
changes per second per page in the decoded recording. Lower is less motion,
even when two encoder rates agree.

| Sink         | Copy  | Tree CPU % | Mean paints/s | Encoded FPS | Marker changes/s |
| ------------ | ----- | ---------: | ------------: | ----------: | ---------------: |
| None         | Full  |     142.80 |          43.1 |           — |                — |
| None         | Patch |      79.95 |          59.9 |           — |                — |
| None         | Patch |      74.33 |          60.0 |           — |                — |
| None         | Full  |     151.69 |          36.7 |           — |                — |
| H.264 + tone | Full  |     176.34 |          35.8 |       44.54 |              9.7 |
| H.264 + tone | Patch |     100.69 |          60.0 |       44.51 |             41.1 |
| H.264 + tone | Patch |      95.51 |          60.0 |       44.57 |             42.9 |
| H.264 + tone | Full  |     174.58 |          37.2 |       44.58 |             10.3 |

The reduced CPU cost (44% with recording) and motion gain are repeatable.
The H.264 limit is unchanged. Two overlapping pages put a 50% blue shape
over red, switching sides every three animation frames. Verify that the
previous location is pure red and only one side is purple. All 612 checked
candidate frames passed, including 4K, hide/reveal and a full-viewport border.
The browser-layers Tear probe passed 10/10 trials (80 steps, seed 42).

```sh
python3 -B tools/native-renderer/pages.py --count 8 --format 2160p60 --tone --seconds 7
python3 -B tools/native-renderer/pages.py --count 2 --format 2160p60 --overlap --seconds 4
python3 -B tools/native-renderer/pages.py --count 2 --format 1080p60 --overlap --full-damage --seconds 4
python3 -B tools/native-renderer/pages.py --count 2 --overlap --visible 1 --seconds 4
```

## 20. Exit during active Chromium paints

Hypothesis. Even a full-page invalidation on every animation frame must
let the control owner react to a cut or EOF within the agent's five-second
grace period. Exercise a burst of real 4K60 layers, wait for concurrent
paints from every page, then either keep the stack or remove layers while
the pages are active. Run this Tear model separately from timing samples.

Keep the isolated paint-exit probe. The stdin reader is serial while CEF
and the layers paint concurrently. The initial pass with seed 42 passed
3/3 (9 steps). Omitting EOF triggered graceful-paint-exit on single, keep,
finish. Replay reproduced it and --fixed passed 3/3 (9 steps). The token
controls the command sequence. The external process and GPU run in real time.

```sh
cd tools/native-renderer
export PATH="$PWD/node_modules/.bin:$PATH"
tear test paint.tear.ts --runs 3 --seed 42 --jobs 1
tear test paint.tear.ts --test paint-exit --plant-bug --replay tpbt1_VFBCVAEBAAAAAAAAACoDAAADAAAAAAAAAgAAAAAAAAEAAAAASr1sdw --twice
tear test paint.tear.ts --test paint-exit --fixed --runs 3 --seed 42 --jobs 1
```

## 21. First output packet

Hypothesis. The packet that wakes a sink waiting for codec setup can be its
first usable keyframe. The same applies when the encoder reopens. Preserve
that one packet for the matching generation and count it only once. Do not
buffer the audio lead-in. Compare repeated cold starts with Web Audio at
4K60 and measure gaps at PTS zero separately from subsequent continuity.
Trace a short run to tell which kind of packet wakes the receiver.

Keep Vignette e9060624. A trace at 1080p60 showed that the packet waking
the sink was the first keyframe (PTS zero). At 4K60 it was sometimes an
AAC packet at −1024 samples followed by more audio ahead of the picture.
Preserving one packet covers the first case. Start after the keyframe
as before in the second case. The traced 4K recording had a 363 ms gap
at zero. In subsequent ABBA trials with two pages and a tone, the two
original 4K60 recordings both had 180 ms initial gaps and the two
1080p60 originals had 137 ms gaps. All four candidates had 21.33 ms
maximum spacing, with no skipped audio after warmup. The fix is
deliberately limited to a single packet and cannot guarantee gapless
startup with early audio.

## 22. Isolating the 4K60 encoder

Hypothesis. The default realtime H.264 session might run slower than
other configurations of the same hardware encoder. Compare the same
NV12 frames at 35 Mb/s with the realtime hint disabled, with reordering,
with explicit CBR, and with reduced reference or entropy costs. OBS sets
the realtime hint to false in its [VideoToolbox plugin](https://github.com/obsproject/obs-studio/blob/master/plugins/mac-videotoolbox/encoder.c).
Isolate the codec from both Vignette and FFmpeg by feeding the native
compression session directly as a second control. Keep the existing show
and simulators running. Require actual encoded 3840×2160 frames and a
continuous 60 Hz timeline in the final check.

Reject the settings hypothesis. The 300-frame 4K FFmpeg tests all
took 6.520–6.545 seconds (46 FPS), including the two controls and
`-realtime 0`, `-realtime 0 -bf 2`, `-constant_bit_rate 1`,
`-max_ref_frames 1 -prio_speed 1 -power_efficient 0 -spatial_aq 0`
and `-coder cavlc`. Use each option group after the flags in stage 16.

The direct harness requires hardware and reuses four immutable NV12
buffers from the session pool. Count the completed samples through flush.
Of 300 frames, none were missing. On this M4 with the 1080p29.97 show
active, H.264 ran at 46.83 FPS, 46.92 offline, 47.22 with reordering
offline, 46.75 with speed priority, 46.66 on repeat and 44.26–44.39
with low-delay rate control. In 1080p the control ran at 172.96 FPS.
HEVC at 4K reached 77.61 and 77.40 FPS. Discard low-delay with speed
priority and the one-frame delay request. Each returned OSStatus -12900.
The local AppleAVE2Driver lists AVCEncoderMaxPixelRate = 248832000 and
HEVCEncoderMaxPixelRate = 497664000. Neither is a hard observed ceiling.

```sh
clang -fobjc-arc -O2 -Wall -Wextra -Werror tools/native-renderer/vtbench.m \
  -framework VideoToolbox -framework Foundation -framework CoreMedia -framework CoreVideo -o target/native-lab/vtbench
target/native-lab/vtbench
target/native-lab/vtbench --offline --reorder
target/native-lab/vtbench --low-delay
target/native-lab/vtbench --hevc
```

## 23. 4K60 codec controls

Hypothesis. The native HEVC control has enough headroom to sustain 60 FPS
with the same browser stack, even where the H.264 session runs below 47.
Use the existing explicit encoder setting only for local recordings.
Check codec, keyframe, clock, delivered motion and tone. Also measure the
existing CPU H.264 alternative separately. The agent normally sends H.264
to the rest of the video stack. Do not change the published format.

Keep the explicit encoder benchmark. The video is the same local
H.264 4K60 testsrc2 file with a 35 Mb/s output request, recorded beside
a tone. FFprobe checked dimensions, first keyframe and codec. Decode
and check all identity markers after timing. All six runs below had
zero audio drops, zero late frames and zero gaps after audio warmup.

| Encoder           | Pages | Video | Tree CPU % | File FPS | Video drops | Mean marker changes/s |
| ----------------- | ----: | ----- | ---------: | -------: | ----------: | --------------------: |
| HEVC VideoToolbox |     8 | No    |      88.58 |       60 |           0 |                  53.9 |
| libx264           |     8 | No    |     276.67 |       60 |           0 |                  58.0 |
| HEVC VideoToolbox |     4 | Yes   |     126.63 |       60 |           0 |                  58.9 |
| libx264           |     4 | Yes   |     386.66 |    59.88 |           1 |                  52.6 |
| HEVC VideoToolbox |     8 | Yes   |     161.81 |       60 |           0 |                  48.5 |
| libx264           |     8 | Yes   |     446.39 |    59.88 |           1 |                  41.8 |

Eight to nine seconds per timed window. These are separate trials on
a busy host. The Homebrew FFmpeg build has libx264. The macOS distribution
uses a different FFmpeg build without it. Keep published H.264 as the
default. Test explicit HEVC over the actual programme path before relying
on it for delivery.

```sh
clip=target/native-lab/media/55555555-5555-4555-8555-555555555555.mp4
ffmpeg -v error -n -f lavfi -i testsrc2=size=3840x2160:rate=60 -t 28 -c:v h264_videotoolbox \
  -realtime 1 -allow_sw 0 -b:v 30M -g 60 -colorspace bt709 -pix_fmt yuv420p "$clip"
python3 -B tools/native-renderer/pages.py --count 8 --format 2160p60 --tone --seconds 9 --video "$clip" --encoder hevc_videotoolbox
```

## 24. Scaling many transparent overlays

Hypothesis. With small updates, the 4K60 limit will move beyond eight
full-size layers, while large dirty regions will still encounter the old
copy limit. Use the same local page per layer with a different URL at one
site. Every viewport covers the canvas, even though the marker's footprint
shrinks as the stack grows. Measure 60 Hz animation and actual file timing
independently using hardware HEVC so that the H.264 limit cannot mask
browser scaling. Cross-check without a sink, with a video and at lower
resolutions. Repeat on either side of a slowdown, including full damage.
Keep the tone off in scaling runs unless noted. Use a mean of less than
95% of target for the page paint threshold and inspect per-page minima.
For delivery, also inspect the longest PTS gap, late frames and lost
frames. An animation can miss changes even with perfect timestamps.

On this M4 with the desktop and simulators running, a complete overlay
viewport does not imply every pixel changes. These seven-second
HEVC trials used separate moving overlays. Each cell gives mean paint
FPS across the visible pages. Repeated counts show both trials.

| Viewports | Small changes | Full damage | Small changes without a sink |
| --------: | ------------: | ----------: | ---------------------------: |
|         1 |          60.1 |        60.2 |                              |
|         2 |          60.0 |        60.0 |                              |
|         4 |          60.0 |        60.1 |                              |
|         6 |               |        41.7 |                              |
|         8 |          60.0 |        33.1 |                              |
|        12 |          59.9 |             |                              |
|        16 |   59.9 / 60.0 |             |                         60.0 |
|        18 |          51.6 |             |                         56.9 |
|        20 |   46.1 / 45.9 |             |                         52.2 |
|        22 |          41.0 |             |                              |
|        24 |   36.7 / 36.3 |             |                         41.6 |

Keep the small-patch optimization. The threshold was between 16 and 18
4K60 viewports, or four and six with a full-canvas changing border.
The six and eight full-damage trials still recorded 60 FPS but only
14.9 and 12.3 marker changes/s per page. Reducing encoder load alone
cannot fix these repeats. At 24 small overlays the renderer itself
was late 7 and 8 times and recorded 58.83 and 59.50 FPS. At 16
the two trees used 150% and 183% CPU and 888 and 884 MiB summed RSS.
These are local same-site pages. A page with video, filters or a
different renderer process can be substantially more expensive.
For these runs use `pages.py --format 2160p60 --count N --encoder hevc_videotoolbox --seconds 7`
and add `--full-damage` or `--render-only` for the controls.

At 1080p60 with H.264, the mean page rates were 60.0 at 32,
57.7 / 59.5 at 40, 52.4 at 42, 50.7 / 50.3 at 44, 44.9 at 48,
38.6 at 56 and 36.3 at 64. All of those recordings still measured
60 FPS. At 720p30 the sweep reached 64 without crossing the threshold.
Six to seven seconds per window after warmup. Use the visible
updates and the recording together when judging motion.

## 25. H.264 decode

Hypothesis. The H.264 camera currently goes through the normal FFmpeg
decoder. VideoToolbox decoding could reduce CPU and decoded image memory,
but transferring every frame back to the CPU may eat the gains. Compare
the same 600 frames on the 4K60 clip in software, in VideoToolbox with
NV12 transfer and without a transfer. Keep output encoding out of this
measurement. A viable production change must retain software decoding,
RTSP, RTMP, files, non-AVC inputs, colour and sound-only mode.

On the M4, time 600 frames without real-time pacing, with the show still
running. With software decoding the two FFmpeg runs took 4.08 and
4.02 CPU seconds, with NV12 transfer 1.48 and 1.45 and with VideoToolbox
surfaces 0.61 and 0.71. Peak RSS went the other way, about 66 MiB
software, 327–338 MiB transferred and 173 MiB native. Wall times were
4.0, 5.0 and 4.3–4.5 s respectively. Keep the CPU hypothesis for an
integrated trial. Reject the memory claim for the isolated process.
The hardware encoder and the decoder are separate choices.

## 26. Choosing the native programme codec

Hypothesis. A single explicit choice can select Apple HEVC for the
native programme and the same MediaMTX offline track, with H.264 as the
default. Verify actual RTMP ingest, loopback RTSP playback, previews,
recording and publisher loss/replacement with both codecs in isolation
before enabling it. Check what a switch back to OBS does to the offline
track. Do not change input selection or send to any external destination.

Keep H.264 by default. An explicit `AGENT_NATIVE_VIDEO_CODEC=hevc`
selects HEVC for the native renderer and H265 for its matching offline
track. The CLI and desktop host read it at startup. OBS still gets H264.
Use Vignette 02a11742 or later with this agent. The runtime asks
libavcodec to open a matching encoder and reports the actual name.
The existing explicit encoder override in Vignette still works. If no
HEVC encoder opens, do not silently feed H.264 to an H.265 track.
All destinations share one encode. Only use HEVC when every destination
and player supports it. The agent warns if forwarding or previewing.

The loopback harness used real `NativeRenderer`, MediaMTX 1.21.2 and
moq 0.22.2-ctv.1, two moving local browser pages and a recording.
With the variable unset it opened h264_videotoolbox. With hevc it
opened hevc_videotoolbox. In each case RTSP, RTMP, recording and a
MoQ receiver's fMP4 stream had the selected 1280×720 video plus AAC.
A plain FFprobe RTMP reader saw only audio on HEVC. It needed
`-rtmp_enhanced_codecs hvc1`. A fresh reader could see the 1920×1080
standby segment until a keyframe arrived. Stopping restored the
standby track, switching to OBS tracks restored H.264 and switching
back restored HEVC. No external relay or forward was used.

Build the harness and set absolute paths to the two installed agent
binaries in `MEDIAMTX` and `MOQ`, and the paired runtime in
`AGENT_VIGNETTE_NATIVE`. The example requires a fresh directory, an
encoding JSON argument and one or more local HTML file arguments.
It prints the actual loopback ports. It accepts `start`, `stats`,
`preview <port>`, `unpreview`, `stop`, `standby`, `native` and `exit`
on stdin. To receive the local preview use a free loopback port
and start `"$MOQ" --listen-tcp-bind 127.0.0.1:<port> --auth-public lab --broadcast lab export fmp4 >preview.mp4`
before sending `preview <port>`. Stop the receiver with SIGINT after
a few seconds and inspect the result with FFprobe.

```sh
nice -n 10 cargo build --locked -j 2 -p ctv-agent-output --example native_program
cd tools/native-renderer
export PATH="$PWD/node_modules/.bin:$PATH"
tear test program.tear.ts --jobs 1 --seed 42 --runs 2
tear test program.tear.ts --test programme-tracks --plant-bug --replay tpbt1_VFBCVAEBAAAAAAAAACoBAAACAAAAAIJecyo --twice
tear test program.tear.ts --jobs 1 --fixed --seed 42 --runs 2 --weight h264=0 --weight native=0
```

`live-and-standby-codecs` checked actual track names and a 640×360
live picture on either side of a stop. Both pairs of runs passed
(12 steps each). The deliberately swapped codec failed on the first
standby probe at `/codecs/1` and reproduced on replay.

## 27. Windows portability

Hypothesis. The ownership, overload and visibility changes should work
on Windows with a different GPU and FFmpeg's own encoder candidates.
Start with the matching Windows CI build of 1987e1c5 and a clean cache
in a temporary directory. Use the same embedded local pages. Compare
actual file codec, dimensions, timing, motion and shutdown to a cross-built
runtime. Use psutil for Windows process CPU time and summed working sets
instead of invoking PowerShell for each tick. Keep other applications
running. Builds on the Mac do not share a CPU or GPU with Windows tests.

The stock Windows build selected h264_amf. At 4K60 with one and four
pages it accepted 32.66 and 31.98 FPS, with 90 and 121 audio drops. Its
renderer RSS was 2084 and 2076 MiB. A 60 FPS prefix again hid almost
five seconds of backlog. A render-only eight-page stack missed the
ten-second shutdown deadline. SSH ran in Windows session 0 and Chromium
reported DCompositionCreateDevice3 access denied, so these results are
specific to this headless session. Hypothesis. AMF speed or low latency
choices may raise H.264 throughput. Compare in standalone FFmpeg first.

On the Ryzen 5 5600 with a Radeon RX 580, 240 black NV12 frames at
35 Mb/s through h264_amf took 7.78 s. Speed priority and ultra-low
latency each took 7.77–7.78 s. HEVC speed priority took 12.49 s.
Discard the AMF flags as a route to 60 FPS here. Four 4K30 overlays
on the original build recorded 30 FPS. At 1080p60 four and eight
pages recorded 60 FPS and used 71.59% and 109.65% CPU. At 16, 24 and
32 the original build did not exit within 10 s. At 720p30, 16 and 32
recorded 30 FPS and 48 missed the same deadline. All eight pages
still painted at 30 Hz when seven were hidden.

Windows ran the matching original CI archive. Application Control
rejected the cross-compiled replacement with WinError 4551 before
startup. Leave that policy in place. These are baseline results only.
The Mac and Windows builds can use different encoders and expose
different hardware through libavcodec.

## 28. Decoding on a second GPU

Hypothesis. FFmpeg can use Direct3D 11 to decode the same 600 4K AVC frames
on the RX 580, but a readback to NV12 might be slower than software.
Compare software, native surfaces and a transfer on the same compressed
file over SSH. Record total process CPU time and wall time separately.
If this device fails or is slower with transfer, keep the default CPU
path there. Do not change application control policy.

Same clip by SHA-256, same FFmpeg 8.1 family, two runs per mode.
Software took 10.47 and 10.86 CPU seconds and 1.24–1.26 s wall.
Direct3D 11 surfaces took 0.22 and 0.39 CPU seconds and 5.15 s wall.
Transferring to NV12 took 1.03 and 0.77 CPU seconds and 4.88 and
4.84 s wall. That is ample for one stream but below software's peak
throughput. Keep a hardware option for a single stream. Keep software
as the Windows default pending integrated multi-input testing.

## 29. Decoding through libavcodec in the renderer

Hypothesis. Giving the existing FFmpeg decoder an appropriate device
and handling NV12 in the compositor will lower CPU in a real 4K60
scene without taking over platform-specific codec selection. Hold
the AVFrame until the upload is consumed. Compare software, a transfer
and a libavutil direct mapping when supported. Measure decoded output,
colour, CPU, RSS, frame cadence and shutdown with multiple overlays
and a video. Preserve software operation if no device or no suitable
format is available. Exercise ordinary files, RTMP and mode switches.

Hypothesis. A separate bound on the decoded queue will lower surface
retention on all platforms. Check the limit separately from decoder
selection, including how far live inputs get behind and whether audio
becomes discontinuous.

Keep libavcodec, the live queue limit in stage 30 and the option
to map hardware frames. With one 4K60 AVC clip, eight 4K60 overlays,
Web Audio and HEVC output the software controls used 191 / 202% tree
CPU, the mapped runs 129 / 132% and the transfers 137 / 140%. One
core is 100%, excluding the system's separate video services. Median
renderer RSS was 434 / 435, 411 / 435 and 439 / 457 MiB respectively.
Each mode recorded 60 FPS in the first half of a mirrored six-run
sequence and 55.62 to 57.25 in the second half. No gaps in the tone.
The CPU saving was reproducible. Encoder headroom still varied.

## 30. First live picture

Hypothesis. A live camera cannot meet a read-ahead target that advances
at wall-clock speed. At 15 FPS a 90-picture cap should then cost six
seconds even before probe time. With no video there is no picture cap.
Run one real live source and inspect the native frame counters after four
seconds of incoming MPEG-TS over a loopback TCP socket. Compare real time
with a fast sender, keeping the connection open in both cases.

The two-step `first-live-picture` check failed on the original player at
10 FPS. Replay reproduced the absence of frames. The fast control
passed 2/2. Withholding its bytes failed in two steps, replay
reproduced that failure and the restored control passed 2/2. The
model uses an in-memory local stream from FFmpeg with libx264,
the native source example and a headless renderer with web disabled.

```sh
tear test live.tear.ts --jobs 1 --runs 2 --seed 42 --weight paced=0
tear test live.tear.ts --test live-picture --replay tpbt1_VFBCVAEBAAAAAAAAACoCAAEDAAAAAAAAAQAAAAD2m_TR --twice
tear test live.tear.ts --test live-picture --plant-bug --replay tpbt1_VFBCVAEBAAAAAAAAACoCAAADAAAAAAAAAQAAAADGScy0 --twice
```

Hypothesis. One bounded packet reader per live source can let timed
delivery run independently of network stalls. Deliver due media before
requesting more, cap retained pictures and sound, and keep the file
player's existing read-ahead. Compare a paced source, audio-only,
short stalls, disconnects, a late track and a fast 4K file via the
live plugin. Check picture and sound timing on actual recordings.

Stage 30 timing hypothesis. The four-second replay now sees pictures
and six fresh trials passed. With the original 70 ms audio lead a
flashing test signal led its picture by 48–51 ms on a steady socket
and by 39–64 ms with some writes held 65 ms. Given two 1024-sample
blocks of prebuffer and a mixer pull every 21.33 ms, a live lead of
about 32 ms should better align the two edges. Compare recordings,
including a forced disconnect. Keep the file player's lead unchanged.

Keep Vignette 344afdcd. The first 30 Hz flash moved from PTS 4.067 s
to 1.133 s. The 11 s sound-only control decoded to silence. The new
player delivered all ten tones. The first live pacing trial with eight
4K overlays and a 4K60 input used 435 and 411 MiB of renderer RSS
against 1436 and 1451 MiB before. Tree CPU was similar and all four
runs had continuous audio. The new runs recorded 59.86 and 60 FPS,
the controls 60 and 55.85. The memory result is much more decisive
than the throughput comparison.

Keep the 32 ms live audio lead. One early file had eight flashes
and nine tones instead of ten each. Recheck using each decoded frame's
PTS and both timelines. Four further 11 s recordings, two with writes
delayed 65 ms, each had ten flashes and ten tones, median audio lead
7 ms, worst 42 ms, zero output drops and last video PTS 10.967 to
11.033. Disconnect at 8 s and the next connection arrived at 9.10 s,
with flashes and tones back at 10.23 / 10.21 s. A sound-only reader
also recovered. With 150 ms of injected jitter the maximum audio lag
rose to 59 ms. The stalled probe exited in 1.04 s. Four independent
1080p30 players delivered about 120 source frames/s with a nonzero
recorded tone. One additional scoped reader thread per live source
allows deadlines during blocking reads. It can hold eight compressed
packets. Stop reading ahead at six pictures, 32 total queued frames
or 200 ms, and rebase large timestamp discontinuities. The file path
continues to use its 400 ms horizon.

```sh
python3 -B tools/native-renderer/bench.py --paced --seconds 5
python3 -B tools/native-renderer/bench.py --paced --jitter-ms 65 --reconnect --seconds 10
python3 -B tools/native-renderer/bench.py --paced --mode sound --jitter-ms 65 --reconnect --seconds 10
```

## 31. Picture acquisition and mixed video layers

Hypothesis. With FFmpeg's no-buffer probe a live H.264 stream may
begin on a predicted frame. Asking libavcodec to discard dependent
frames until a keyframe should prevent VideoToolbox from submitting
undecodable frames while still parsing headers. Check FFmpeg diagnostics
and actual picture timing, including sources that cannot use hardware.
Compare one 4K60 input and four independent 1080p30 players under eight
full-size local pages. Check colour in each tile after encoding.

Keep the decoder's keyframe gate during acquisition. An initial
hardware trial logged 59 decode errors between probing and the first
keyframe. The repeats with the gate had none. The red/blue switches
showed the intended order. Seven sampled RGB values per clip matched
software for 4:2:0, 4:4:4, full-range, 10-bit AVC and a software HEVC
control. NV12 goes to the GPU as two planes. Other formats retain
their normal conversion path. At 962×542 the hardware path did not
save CPU (25.79 vs 24.80%). A 320×180 jitter trial split the first
tone. Use the tested size of 1080p for the automatic Mac trial,
keep smaller inputs in software and check both defaults.

Keep Vignette 498ed7b2. With the default, the small jittered input
used YUV420P software and showed all ten flash/tone pairs with 5–30 ms
of sound lead. The 1080p and 4K inputs both mapped NV12. The four-tile
scene accepted 59.96 FPS. One 4K input under the same overlays accepted
55.74 FPS and dropped 39 frames. Both averaged 8 ms of synchronous
readback. Continue investigating output separately.

## 32. Hardware session contention

Hypothesis. A hardware decoder useful for one input may lose its
advantage under simultaneous video sessions. Check four independent
1080p30 inputs on the Mac in the integrated scene and on Windows
through FFmpeg's installed D3D11 backend. For the Windows CLI isolate
the decoders, retain the same compressed 1080p30 source in all four,
and compare process CPU time and actual media time. No new binary.

Hypothesis. The packaged FFmpeg VideoToolbox encoder exposes a
software requirement. Test whether this provides H.264 throughput
above the hardware control at 4K60 before considering any change to
the native encoder policy. Retain the existing libavcodec route.

At 4K60 with four independent 1080p30 clips and eight transparent
pages, tree CPU averaged 133% in software and 115% with VideoToolbox
decode. Renderer RSS fell from 402 to 389 MiB. All four nine-second
windows recorded 60 FPS, zero drops and the expected colours in the
four tiles. One hardware run had four late frames. At 1080p60 H.264
output, CPU fell from 118% to 107%, both recorded 60 FPS. Reproduce
with `pages.py --count 8 --format 2160p60 --encoder hevc --tone --video <1080p30-testsrc2.mp4> --cameras 4 --check-pattern --seconds 9`.
Compare `VIGNETTE_HW_DECODE=off`, `auto` and `transfer`.

On Windows, decoding four copies of 12 seconds at 1080p30 via D3D11
and downloading NV12 took 0.97 / 1.52 CPU seconds and 5.17 / 4.94 s
wall. Software took 4.00 / 4.08 CPU seconds but only 0.51 s wall.
Keeping frames on the GPU took 0.75 CPU seconds and 4.72 s wall.
Keep the Windows option explicit until tested in the renderer.

Discard forced VideoToolbox software H.264. A black input reached
69–72 FPS. With 360 moving frames at 35 Mb/s it only reached 43 FPS,
even with speed priority. Its separate encode service used 31–32 CPU
seconds and about 2 GiB, versus 0.2 s and 20 MiB for the two 35 FPS
hardware controls on this busy Mac. Do not choose on a black probe.

## 33. GPU readback and encoder handoff

Hypothesis. The compositor waits for each NV12 conversion to complete
and copies both planes into temporary vectors. The encoder then copies
them into a libavcodec frame. Hand off at most three pending GPU
buffers, wait for only that submission on the encoder thread and copy
the padded rows straight into the encoder frame. This should reduce
CPU and free the compositor earlier without delaying audio, increasing
backlog or making shutdown fragile. Check aligned and padded strides,
planar output, changing formats, slow encodes, colour and active shutdown.
Run the same workloads on a frozen build before and after the change.

Tear checks recorded output across two changes of format and EOF
while encoding. Use three fresh directories to avoid reusing a file
name. A deliberate 16-pixel width error was caught at step four on
padded → small → padded → finish and reproduced on replay. With no
fault, the frozen decoder build passed 2/2 runs and the candidate
passed 8/8 (32 steps, 24 files). Inspect the MP4, require an initial
keyframe, increasing PTS, the correct dimensions, all frames decodable
and the expected red and blue sides through the middle of each clip.

```sh
cd tools/native-renderer
export PATH="$PWD/node_modules/.bin:$PATH"
tear test readback.tear.ts --runs 1 --seed 42 --plant-bug --jobs 1
tear test readback.tear.ts --test readback --plant-bug --replay tpbt1_VFBCVAEBAAAAAAAAACoEAAACAAAAAAAAAgAAAAAAAAIAAAAAAAABAAAAAKsHCbQ --twice
tear test readback.tear.ts --fixed --runs 8 --seed 42 --jobs 1
```

Keep Vignette b033763a. Each picture owns a GPU buffer until its
encoder call ends. The compositor can reuse the buffer only when
that reference is gone. Stop at three and skip conversion when busy.
On drop, release or cancel the mapping. Give a stalled GPU submission
500 ms on the encoder thread. Preserve a keyframe request on a missed
readback. `readbackMs` now measures residual GPU wait plus the copy
into libavcodec. It used to include the wait on the compositor and
only the first copy. `encodeMs` no longer includes a second copy.
Times on different threads can overlap.

With 4K60 input and output and eight animated overlays, the HEVC
controls recorded 55.75 and 60 FPS on 134 and 126% tree CPU. The new
path recorded 60 and 59.38 FPS on 118 and 115%. With hardware H.264
on the same input, the four recordings all reached 44.39–44.53 FPS.
Mean readback went from 7.50 to 1.19 ms and renderer CPU from 62%
to 57%. Full tree CPU was similar. All four had complete audio and
estimated 188–213 ms of pipeline time outside the recording. Throughput
was still limited by hardware encoding. With four cameras at 1080p60
output, H.264 recorded 59.67 / 60 before and 60 / 60 after. Median
renderer RSS rose about 11 MiB in that case.

The Homebrew build's libx264 recorded 58.86 FPS at 4K with eight
overlays and about 396% CPU. This encoder accepts NV12. Also force
libx265 for a planar encoder with padded 1920-pixel input rows.
It produced 30 FPS with no drops and passed 121 decoded colour checks.
At 4K, translucent overlap passed 421 hidden and 25 revealed frames.
The 31 Rust tests and Clippy passed. Keep both NV12 and planar paths.

## 34. Separating host load from renderer costs

Hypothesis. Changes in concurrent hardware video activity can move
throughput on the same binary, even when no Rust build runs. The four
camera control recorded 37.89 FPS and 60 FPS in one mirrored sequence.
The other two runs reached 60 and 56.85. All four clocks stayed near
live, with no audio drops, but the worst recording had an 883 ms gap.
Record the range of active system video services, aggregate CPU, per-stage
maximum times and per-second frame rates alongside each run. The
services are external to the measured process tree and can include
other applications. Keep their usage separate, log no other process
identifiers and leave other sessions running. Repeat before drawing
conclusions about GPU and encoder headroom.

Keep the extra telemetry. The repeat observed two active encoder
service processes and one active decoder service process throughout
all eight trials. These are process counts from nonzero CPU deltas,
not a count of streams. Each of the eight recordings reached 60 FPS
without dropped frames or sound. The four-camera tree used 115 / 122%
before and 100 / 101% after. Renderer RSS averaged 378 vs 401 MiB.
With one 4K input the two builds were close at 122 / 105 vs 109 / 118%.
One candidate four-camera readback reached 28 ms without losing a
frame. The instrumentation did not capture the earlier stall. Leave
the cause open. A single burst or a single clean run is not conclusive.

## 35. Sustained programme output

Hypothesis. Passing a short direct recording does not establish 4K60
capacity with the agent, its own MediaMTX, live input probes, the
preview publisher and multiple simultaneous outputs. Feed either one
4K60 H.264 input or four independent 1080p30 H.264 inputs over loopback
RTMP, with a single audio track between them. Put eight moving local
pages above the video. Compare HEVC and H.264 under the same load.
Measure the agent's actual output and a separate local preview, decode
the recording, and look for missed camera frames, repeated page updates,
missing sound and accumulated delay. Keep timings separate from builds.

Use `native_program` with `start 1` or `start 4` to add one or four
camera slots beneath the pages. The input path uses the normal demand
configuration with no relay command because the local harness supplies
its publishers. Supply a seekable AVC clip to `program.py`. The sender
loops and remuxes that video in real time, adding an AAC tone only on
the first publisher. The local MoQ receiver and the senders are outside
the measured agent tree. The tree includes its MediaMTX and MoQ publisher.
All ports are loopback only. Wait until all sources have reported.

```sh
nice -n 10 cargo build --locked -j 2 -p ctv-agent-output --example native_program
python3 -B tools/native-renderer/program.py --format 1080p30 --count 8 --cameras 4 --video <clip> --preview --seconds 20
python3 -B tools/native-renderer/program.py --format 1080p60 --count 8 --cameras 4 --video <testsrc2.mp4> --check-pattern --preview --settle 25 --seconds 45
```

At 1080p30 with four 1080p30 inputs and eight animated pages the 20 s
H.264 programme and its preview both measured 30 FPS, CPU 77%, summed
median RSS 1076 MiB. At 1080p60 the 45 s sample reached 60 FPS with
no late frames or dropped video, AAC or output packets. CPU 102%, RSS
1027 MiB. The preview supplied 73.98 s at 60 FPS including warmup.
10,564 camera pictures passed colour checks in the programme. With
the first camera disconnected for three seconds, the 30 FPS programme
and preview continued. One recording contained 112 silent 50 ms
windows (5.6 seconds). The audio track itself had continuous PTS.
Treat recovery separately from packet loss.

Discard the first 25 s 1080p60 and 45 s 4K CPU comparisons. Chromium
helpers left or joined during those samples. Do not reject the media
checks when only CPU and memory are invalid. A Rust build still
invalidates the entire run.

Keep the full programme harness. On a repeat 4K60 HEVC recording
and preview both measured 59.98 FPS, one late frame, no video,
audio or muxer drops, no silent windows and 10,560 matching camera
pictures in the programme. CPU and RSS unavailable due to process
turnover. The pages advanced 60 steps/s but averaged 54.42 visible
changes/s. Long samples may cross a helper restart. In that case
`program.py` returns null CPU and RSS and the timing and media
checks still apply. A preview that exits before unsubscribe fails.
Some versions of the local receiver log a disconnect on unsubscribe.

## 36. Browser motion through a steady encoder

Hypothesis. Independent Chromium and compositor clocks can repeat one
animation frame and skip the next even with perfect encoder timestamps.
Use the existing eight-level animation counter as a modulo-eight clock,
decode its phase steps and compare the inferred advance rate, repeated
frames, jumps, longest hold and source presentations. The estimate
aliases stalls of eight or more animation ticks. Inspect one, four and
eight moving pages, a shared page, and a four-camera scene at 1080p30
and 1080p60. Use the 4K test as a stress case.

Keep the counter probe. With eight pages and four cameras the short
1080p30 and 1080p60 trials had 29.57 and 59.95 visible changes/s.
In the full 45 s 1080p60 programme the eight levels advanced at 60.01
steps/s but only 55.85 distinct changes/s on average. The worst page
showed 47.68. Every repeated tick was essentially paired with a jump
of two steps. The longest hold was 33.33 ms, grey levels decoded within
three units of their intended values and all camera rates stayed near 30. The timing issue can be absent on a short trial.

## 37. Preview joins at the standby transition

Hypothesis. An immediate fMP4 receiver can see an initial standby
configuration followed by the live AVC parameter sets. Even if both
tracks are named H.264, the exporter can reject that change. The
first programme probe reported a valid 1920×1080 and AAC header yet
the receiver had exited with a codec configuration error less than
two seconds after joining. In the next trial subscribe after the first
five-second stats interval and require the receiver to stay up. Check
the duration and decode the last two seconds of its output. Compare
both join times with Tear. Distinguish the fMP4 consumer from the
programme recording and from clients that can replace a rendition.

Keep a separate receiver probe. In the two-step `preview-join` model
the real MoQ CLI first sees the offline programme. After startup it
rejects the new AVC configuration and exits. Both replays reproduced
the error. The live join passed with the last 30 decoded pixels green,
and the planted header-only result failed on both replays.

The installed CLI is 0.22.2-ctv.1. Studio uses `@moq/watch` instead
of this exporter. The experiment does not establish that Studio loses
the preview. Keep the programme and standby path unchanged. Run the
early join separately as a known failing integration diagnostic.
The normal live probe needs the same `MEDIAMTX`, `MOQ`, runtime and
programme example as stage 35.

```sh
tear test preview.tear.ts --test preview-join --replay tpbt1_VFBCVAEBAAAAAAAAACoCAAACAAAAAAAAAQAAAAD3OBiE --twice
tear test preview.tear.ts --test preview-join --plant-bug --replay tpbt1_VFBCVAEDAAAAAAAAACoCAAECAAAAAAAAAQAAAAC2mdMM --twice
tear test preview.tear.ts --runs 1 --seed 42 --weight early=0 --jobs 1
```

## 38. Holding the last picture of a clip

Hypothesis. A non-looping video with B-frames can stop on the wrong
picture because the input ends before libavcodec gives up delayed
frames. Use a short red clip whose last frame alone is blue. Compare
the recorded hold to a direct decode of that file. Vary reordering
and clip length. Exercise the native video asset path with software
decoding first, then hardware and looping playback if it fails.

The eight-frame clip with two B-frames failed in one step. FFmpeg
decoded a blue final frame but Vignette held red. Both the previous
build and b033763a reproduced this with the software decoder. It
also failed with `VIGNETTE_HW_DECODE=auto`. The ordered control held
blue, and deliberately holding the first visible picture failed and
replayed. Generate the tiny inputs at runtime with FFmpeg and put
the verified asset in the runtime's own temporary cache.

```sh
tear test clip.tear.ts --runs 1 --seed 42 --weight ordered=0 --jobs 1
tear test clip.tear.ts --test clip --replay tpbt1_VFBCVAEBAAAAAAAAACoBAAMEAAAAACaF2Rg --twice
tear test clip.tear.ts --test clip --plant-bug --replay tpbt1_VFBCVAEBAAAAAAAAACoBAAAEAAAAABI5EsI --twice
```

Hypothesis. Draining both file decoders and carrying the end time
of the last sample into the next pass should restore the tail at
every boundary. The last blue frame of a 12 FPS clip should last
two or three 30 FPS programme frames, each cycle should stay on the
source clock, and an explicit restart after the hold should produce
red followed by blue again. Check the sound in the recording, including
the join between loops, with a 48 kHz tone. Leave live reconnects separate.

Keep Vignette f74dd45e. The original eight-frame replay failed twice
in both hold and loop modes on b033763a. The first drain candidate
restored blue but sometimes held it for four frames with AAC. FFprobe
showed 1,024 decoded samples for a final packet lasting 256 samples.
Counting the padding added 16 ms each pass. Respect a shorter audio
duration only for files with sample-accurate timestamps. Video uses
the frame duration, falling back to the stream frame rate. Carry the
later end of the two streams into each rewind. A restart clears the
mixer, while a normal loop keeps its buffered sound.

The final candidate passed the original replay with the hardware
device requested and six software holds, eight software loops with
AAC, four hardware loops and four hardware restarts with sound.
Each complete blue interval lasted two or three programme frames,
with cycle starts within one frame of the source clock. No silent
10 ms window appeared between loops in the eight AAC traces. The
restart traces each had two bursts separated by the requested pause.
The planted missing tail still failed on both replays. Set
`CLIP_TRACE=1` and pass `--host-stderr` to inspect the raw sequence.

```sh
VIGNETTE_HW_DECODE=off tear test clip.tear.ts --fixed --runs 6 --seed 42 --jobs 1
CLIP_MODE=loop CLIP_SOUND=1 VIGNETTE_HW_DECODE=off tear test clip.tear.ts --fixed --runs 8 --seed 42 --jobs 1
CLIP_MODE=loop VIGNETTE_HW_DECODE=auto tear test clip.tear.ts --fixed --runs 4 --seed 42 --jobs 1
CLIP_MODE=restart CLIP_SOUND=1 VIGNETTE_HW_DECODE=auto tear test clip.tear.ts --fixed --runs 4 --seed 42 --jobs 1
```

## 39. Chromium scheduling

Hypothesis. Unconditionally sleeping four milliseconds between pumps
can bunch callbacks on the wrong side of a compositor deadline. Use
Chromium's scheduling callback with a main-thread deadline and a
fallback timer. Wake the same wait for host commands. Measure idle
wakeups, CPU, visible updates, simultaneous layers, navigation,
sound-only playback and shutdown. Keep the native window event loop
responsive. No browser work should run on a callback thread.

Initially keep the callback change for resource use and responsiveness.
Stage 41 reverses this decision after a paired overload test. The old
poll and new scheduler ran in A/B/B/A order. At 1080p30 the empty
renderer tree went from 7.35% to 4.69% of a core. With eight static
pages recording it went from 16.34% to 14.65%. Interrupt wakeups in
the renderer process fell from 241 to 149/s idle, 240 to 149/s static,
565 to 437/s with four cameras and eight moving overlays at 1080p60.
The latter runs took 0.34–0.39 s to exit against 1.02 s. Hidden URL
replacement, retained state, shutdown when hidden and audio-only
playback all produced the expected first picture and sound.

Reject a general motion improvement. In the short four-camera 4K60
HEVC runs the pages averaged 51.5 then 58.6 distinct changes/s. One
baseline had 13 late frames. At 1080p60 H.264 the short samples
averaged 59.5 then 58.5. The 45 s live programme held 60 FPS with
no late or missing pictures or audio gaps. Page motion averaged 56.19,
with the worst at 45.68 and a longest hold of 50 ms. Helper turnover
invalidates CPU and RSS for that run. At 1080p30 the 15 s programme
recorded 29.96 distinct changes/s on average and no drops.

## 40. Aligning browser frames to programme time

Hypothesis. Supplying one external BeginFrame to each visible browser
from the same clock used to compose the programme can avoid sampling
unfinished updates. Use the pipeline's start instant and frame rate,
allow time for Chromium to paint ahead of composition, and skip missed
ticks instead of queuing them. Compare per-layer counters over long
recordings, CPU, static pages, sound, hidden navigation and overload.
The compositor must never wait for Chromium.

Use CEF's external BeginFrame only for a browser created under the
programme clock. Leave standalone browsers on their own timers.
Sweep requests made 0%, 20%, 36%, 50% and 75% of a frame after each
programme deadline. The 20% first trial had only 58.7 paints/s and
58.7 distinct changes/s at 1080p60. The animation still advanced
60 steps/s. All eight layers missed almost exactly the same ticks.

Hypothesis. A 60 Hz capture ceiling in addition to the 60 Hz external
clock can discard on-time frames after a delayed tick. Keep requests at
programme rate and vary just the CEF capture ceiling. Reject an apparent
win if the pages themselves run faster, use more CPU for the same
motion, render while hidden or stall when idle.

Discard the raised ceiling. At 1080p60 the 60, 72 and 120 FPS caps
produced 59.44, 59.63 and 59.48 changes/s respectively. The animation
step rate stayed at 60/s. At 4K60 a 120 FPS cap had a worst layer of
49.5 visible changes/s. There is no reliable win here.

Discard external BeginFrame as a production change. The best of the
five phases in the short sweep was 20%, about 3.3 ms after the
compositor tick at 60 Hz. This avoids competing directly with the
compositor while leaving most of the frame interval to paint. The
45 s programme with four cameras and eight overlays improved from
56.19 to 58.81 visible changes/s, with a minimum of 58.16 instead
of 45.68. But it also ran six frames late, recorded 59.86 FPS and
showed a longest hold of 83 ms. The preview averaged 59.9 FPS. Audio
stayed continuous. The static eight-page scene took 17.59% of a core
against the callback pair's mean of 14.65%. Navigation and retained
state were correct and audio continued on the hidden audio bus.
Opening a page again after shutdown showed one black frame. The
callback build showed the expected picture immediately in that case.
Prioritise steady programme delivery and clean cuts. Take only the
callback build into the final overload comparison without the
exploratory clock settings or extra pipeline wiring.

Under overload the external clock produced 60 FPS recordings with
both 16 small-change overlays and eight full-damage overlays at
4K60 HEVC. The latter only painted 22.9 times/s with 22.8 visible
changes/s. Both trials shut down in under 0.35 s.

## 41. Final paired verification

Hypothesis. The retained changes should work together, including
opening the real programme and preview, closing busy browsers,
replacing outputs and finishing file playback. Check the combined
build after removing the clock candidate. Keep performance sampling
separate from compilation. Re-run the original failing traces and
the model suites on the paired build.

The overload control found a regression. At eight constantly changing
4K borders the earlier four-millisecond loop painted 31.0 and 32.4
times/s. The immediate callback loop painted only 9.7 and 9.3 in the
same A/B/B/A trial. Hypothesis. When GPU imports already occupied a
whole polling interval, servicing the next callback immediately makes
contention worse. Try the old brief yield only after an expensive
pump. Keep command wakeups and normal idle waits. Reject the change
if it cannot restore overloaded motion.

One yield after one expensive batch recovered only 24 paints/s.
Check whether briefly keeping the normal polling interval across
the gaps between GPU batches restores throughput while leaving the
idle and ordinary moving scenes on callbacks.

Discard the new scheduling path. Holding the four-millisecond yield
for 100 ms after expensive work recovered only 24.5 paints/s with
9.5 visible updates/s, against roughly 32 paints and 11–12 visible
updates/s before callbacks. Immediate callbacks had produced just
4–5 visible updates/s. All three approaches struggled with eight
simultaneous full-page updates. The idle CPU and shutdown gains of
stage 39 do not justify making that case worse. Commit a253bf2d
reverts 90c23d90. The file-boundary fix in f74dd45e is retained.

The last 20 s callback control with four cameras and eight moving
pages recorded and previewed 1080p60 H.264 at 60 FPS, with 4,560
matching camera checks, no late frames or audio gaps and 57.33
visible updates/s. Its four-camera 4K60 HEVC check also recorded
60 FPS with 54.02 visible updates/s. These numbers describe the
discarded scheduler. See stage 35 for the same live path with the
retained scheduler. The only difference between b033763a and the
final paired runtime is in file decoding and presentation.

The macOS release at a253bf2d was rebuilt and bundled after the
revert. The copy in `target/native-lab/vignette-native.app` has
executable SHA-256
`58820e12092ca7c4c35324089eb62082559ffa3099086c701b838ccb1992697e`.
All 31 Vignette native and process checks passed, along with Clippy,
Rust formatting and the library build without default features.
The x86_64 Windows MSVC release cross-build passed. Stage 27's
Application Control restriction still prevents a Windows runtime
comparison. The temporary remote lab was removed after collecting
the logs. The agent, desktop check and both examples built locally.
The agent debug linker warned about compact unwind table size. The
agent output library test target contained zero tests. The Tear host
checks exercise the real executables separately.

The final Tear run passed 127/127 trials across 12 models, 964 steps
in total, seed 42. Creation, updates, recovery, layer exit and single
pipeline ownership had 20 trials each. Browser layers and clip holds
had six each. Busy shutdown, readback and paced live sources had four
each. Two programme trials and one live preview trial passed. The
original four-layer setup and 10 FPS live input traces also passed
on replay twice each. The preview count covers the settled join only.
The early fMP4 exporter failure in stage 37 remains a separate known
failure and is excluded from the passing total.

Final checks on the retained binary after compilation and Tear had
finished, with four camera players and eight animated pages each:

| Sample                             | Recorded FPS | Visible changes/s per page, mean / minimum | Tree CPU | Summed RSS |
| ---------------------------------- | -----------: | -----------------------------------------: | -------: | ---------: |
| 10 s 1080p60 H.264 live programme  |        60.00 |                              59.86 / 59.22 |  114.31% |  1,091 MiB |
| 5 s 4K60 HEVC local grid with tone |        60.00 |                              44.31 / 42.75 |  109.71% |  1,116 MiB |

The first includes the agent's relays and a 60 FPS loopback preview.
The second isolates the renderer, so CPU columns are not comparable.
Both had zero late frames, video drops, dropped audio, packet gaps
and silent 50 ms windows. Camera colour checks passed on 2,164 and
964 samples. Both used VideoToolbox via FFmpeg. The 4K counters
advanced about 60 steps/s, with repeats paired with two-step jumps.
The file's 60 FPS does not imply 60 distinct overlay updates/s.
These quick checks complement the longer measurements in stage 35.

## 42. Vignette 4.0.0 release candidate

**Hypothesis.** The packaged renderer can run inside another macOS app bundle and deliver the same
programme as the development build. A successful `--version` alone does not exercise Chromium, the
codec libraries, the agent plugin or the preview.

**Check.** Use the Apple silicon archive from [the release build](https://github.com/changesbyjames/vignette/actions/runs/49006041030)
at `47bc1881`. Verify its SHA-256 and code signature, then place the complete renderer bundle in
`Conservation Agent.app/Contents/Helpers` in the lab. Build the agent harness against the same Vignette
commit. Finish Rust builds before sampling. Use four local H.264 inputs and eight animated pages with
the real MediaMTX path, recording and a live MoQ viewer. Test the two codecs separately for 20 seconds
each after warmup.

| Programme     | Recording and preview FPS | Page changes/s, mean / minimum | Tree CPU | Summed RSS |
| ------------- | ------------------------: | -----------------------------: | -------: | ---------: |
| 1080p60 H.264 |                     60.00 |                  59.62 / 57.42 |  110.86% |  1,083 MiB |
| 2160p60 HEVC  |                     60.00 |                  50.29 / 42.00 |  122.79% |  1,228 MiB |

Both runs used VideoToolbox through FFmpeg. Each passed 4,564 camera colour checks, recorded no
late or dropped video, audio packet gaps or silent 50 ms windows, and shut down in 0.401 seconds.
A separate H.264 run deliberately stopped the only publisher with audio for three seconds. Packets
kept their cadence while the mixer produced silence, and audible sound returned after reconnect.
Tear passed four browser-layer runs, three paint-and-exit runs and the original four-layer
resize replay in the nested bundle.

**Conclusion.** Keep the packaged runtime and the nested-bundle fix. These short checks establish
that both programme paths work on this Mac. The 4K overlays still repeat frames, and the HEVC
measurement says nothing about the H.264 encoder's 4K throughput.

## 43. Linux container startup

**Hypothesis.** The pinned Debian slim image can run a native output after installing Chromium's
system libraries and a graphics driver. A version check alone may miss failures when a page first paints.

**Check.** Run the Linux ARM64 distribution in a clean container without a display, network or GPU
passthrough, as UID 1000. Limit it to two CPUs and 2 GiB. Record a red local page at 320 × 180, 15 FPS,
then decode the recording. Check the separate lite image for the absence of the graphics packages.

The original image lacked 25 shared libraries. Installing Chromium's dependencies and Vulkan let
`--version` run, but the GPU process aborted. With Mesa EGL and DRI added, publisher and heavy recorded
H.264 and AAC with a red final frame. The public ARM64 release displayed the page in 100 of 103 frames
on publisher. The first frames precede page load. Lite retained its CA certificates and tini without
Chromium or Mesa.

On this Mac, the public x64 build under Linux emulation aborted in Chromium's GPU process on three of
five starts without a display. Forcing surfaceless EGL still failed on one of four starts. A virtual
display passed three of three starts. These checks do not measure native x64 hardware.

Build the complete ARM64 images with the release pins. All three reported the expected agent,
MediaMTX and moq versions offline. None preinstalled Vignette. Mount the verified runtime read-only
and register the image's own `ctv-agent` executable as a source plugin. With no GPU, one of three
publisher runs and two of three heavy runs recorded the expected red page. The other three aborted
in Chromium's GPU process. Both images registered `ctv-stream`. GPU passthrough was unavailable here.

**Conclusion.** Keep the graphics libraries in publisher and heavy and the Vignette download on demand.
Use a GPU for production. GPU-less rendering is best effort. Leave Xvfb out of the image.

## 44. Public release and installation

**Hypothesis.** Conservation can use Vignette 4.0.0 directly from the public releases without a manual
runtime install or the old Node agent. A source build can conceal archive layout, permission or packaging
problems, so test the published files.

**Check.** Compare both public npm tarballs to the release workflow's artifacts and registry SHA-512.
All ten OBS executables were present with execute permissions. The studio and shows installed from a
frozen lockfile, type-checked, and built the broadcast bundle with its seven assets. The ARM64 Mac
agent harness installed the complete runtime into an empty store, checked its version and reused that
store from a second directory with network access blocked. A blocked download with no cache and an
intentionally wrong checksum in an isolated build each left no install record or staging directory.
The nested app's ad hoc signature passed local verification.

With the public ARM64 Mac runtime, Tear passed 140 trials (1,024 steps) plus the four-layer resize
and slow live input replays. This includes two preview joins after startup. Early joins remain outside
the passing set, as described in stage 37. With the helper embedded in the rebuilt desktop app, four
page trials, three paint-and-exit trials and the resize replay passed. The desktop executable also
served as the source plugin in the create, update and recovery trials without opening a window.

On Windows, the published x64 archive passed its SHA-256 check and ran over SSH on the Radeon RX 580
with Direct3D 12 and FFmpeg's `h264_amf`. One local page and a separate four-layer 720p60 run both
recorded and stopped cleanly. All four colours were present in 684 of 697 frames including the last.
Decode the picture to RGB before checking the centres of the four quadrants. Reducing a YUV 4:2:0 frame
to 2 × 2 first shares chroma across all four samples and produces false negatives.

Repeat stage 42 with the public Apple silicon build while the existing show and simulators continue.
No Rust compiler ran during sampling. The 20-second 1080p60 H.264 recording and MoQ preview ran at
59.95 FPS with one late frame and zero drops. The two 4K60 HEVC recordings ran at 56.79 and 55.96 FPS
over 20 and 25 seconds with 64 and 90 video drops. The previews measured 56.13 and 55.65 FPS.
All three recordings had continuous audio packets. The last had one 50 ms silent interval at 2.65 s.
A browser helper exited at second 21 of the last run, so discard that run's process-tree resource totals.
The public and stage 42 Mac renderer executables were byte-identical. The system had up to four active
VideoToolbox encoder services during these runs. The measurements cannot isolate their effect.

**Conclusion.** Keep the 4.0.0 pins and on-demand installation. H.264 remains the default. Treat 4K60
HEVC as dependent on workload and available encoder capacity, even on this Mac.

## 45. Browser startup on the published Mac builds

**Hypothesis.** A slower first paint under Rosetta can make the two-page colour check fail at the
end of its five reporting intervals. Separate a startup delay from a persistent failure by decoding
every frame with a longer observation period. Keep the original Tear assertion.

The Intel archive reported 4.0.0 and recorded a red page on the M4 under Rosetta. Chromium warned that
this translation path is unmaintained. Tear hit a ten-second timeout on the initial run. The two timeout
replays and the pipeline resize replay passed. With shrinking disabled, seed 42 also produced changing
colours on the last three frames. Replay the original eight actions from this directory with
`AGENT_VIGNETTE_NATIVE` set to the release executable.

```sh
tear test pages.tear.ts --test browser-layers --replay tpbt1_VFBCVAEDKF0RD4F5daIIAAUGAAAAAAACBgAAAAAAAgYAAAAAAAAGAAAAAAADBgAAAAAAAAYAAAAAAAIGAAAAAAABAgAAAADMMuhc --twice
```

The exact replay passed twice on each architecture. In two longer observations under Rosetta, the
expected red and blue first appeared at frame index 19 and held for 218 and 217 frames. At 30 FPS
that first paint can come after the original probe. These are emulation results, not a native Intel test.

**Separate finding.** Repeating the eight actions with a fresh Vignette `--dir` on the external SSD
left both halves black in all three ARM64 recordings and all three translated Intel recordings.
On ARM64, moving the HTML files to internal temporary storage still left both halves black across
231 frames. Moving only the runtime directory to internal temporary storage restored both colours
by frame index 6, with the pages and recording still on the external volume. Long paths, spaces
and a matching directory hierarchy under the system temporary directory also worked.

**Conclusion.** Keep the regression and the original timing threshold. On this Mac, use local internal
storage for the runtime directory. The agent puts it under `obs/native` in its data directory.
The cause of the external-volume failure remains open. The test does not establish that every
external drive, browser URL or show is affected.
