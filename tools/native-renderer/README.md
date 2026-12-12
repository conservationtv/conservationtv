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
