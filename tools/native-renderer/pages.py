"""Drive local browser overlays through Vignette's control and recording paths."""
import argparse
import array
import colorsys
import json
import os
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from bench import measure, sample

CANVAS = dict(width=1280, height=720, frameRate=30)
COLOURS = ['e63939', '33da45', '3354eb', 'f5de25', 'e339d3', '20dce6', 'f38a20', '8535ca']
COLOURS += [bytes(round(c * 255) for c in colorsys.hsv_to_rgb(i / 56, .78, .85)).hex() for i in range(56)]
GATE = dict(x=896, y=64, width=128, height=64)


def wakeups(pid):
    if sys.platform != 'darwin':
        return None
    import ctypes
    # Darwin rusage_info_v0 contains a 16-byte UUID followed by ten 64-bit
    # counters. ri_interrupt_wkups is the fourth. This covers the entire
    # renderer process, including the frame and audio clocks.
    info = (ctypes.c_uint64 * 12)()
    if ctypes.CDLL(None).proc_pid_rusage(pid, 0, ctypes.byref(info)):
        return None
    return info[5]


def rect(index, count):
    cols = 1 if count == 1 else 2 if count <= 4 else 4 if count <= 16 else 8
    rows = (count + cols - 1) // cols
    width, height = CANVAS['width'] // cols, CANVAS['height'] // rows
    return dict(x=index % cols * width, y=index // cols * height, width=width, height=height)


def item(index, source, frame, visible=True):
    placement = dict(destination=frame, sourceCrop=dict(top=0, left=0, bottom=0, right=0),
                     alignment=dict(horizontal='center', vertical='center'), fit='stretch')
    return dict(id=f'item-{index}', sourceId=source, frame=frame, placement=placement,
                visible=visible, opacity=1, rotation=0)


def page(path, index, box, moving, probe=False, silent=False, overlap=False, full_damage=False):
    # A colour identifies the page. The neighbouring grey patch changes on every animation frame.
    path.write_text(f"""<!doctype html><meta charset="utf-8">
<style>
body {{margin:0;overflow:hidden}}
section {{position:absolute;left:{box['x']}px;top:{box['y']}px;width:{box['width']}px;height:{box['height']}px}}
div {{position:absolute;left:20%;top:40%;width:25%;height:20%;background:#{COLOURS[index]}}}
#tick {{left:55%;background:#888}}
span {{position:absolute;top:61%;left:20%;color:white;font:bold 24px sans-serif}}
</style>
<section><div></div><div id="tick"></div><span>Camera {index + 1}</span></section>
<script>
let i = 0;
const patch = document.createElement('aside');
if ({json.dumps(overlap)}) {{
  patch.style.cssText = 'position:fixed;left:33%;top:8%;height:14%;' +
    ({index} === 0 ? 'width:34%;background:red' : 'width:14%;background:rgba(0,0,255,.5)');
  document.body.appendChild(patch);
}}
const border = document.createElement('aside');
if ({json.dumps(full_damage)}) {{
  border.style.cssText = 'position:fixed;inset:0;border:4px solid gray';
  document.body.appendChild(border);
}}
function paint() {{
  const grey = 20 + (i++ % 8) * 30;
  const colour = 'rgb(' + [grey,grey,grey] + ')';
  document.getElementById('tick').style.background = colour;
  if ({json.dumps(overlap and index == 1)}) patch.style.left = (i % 6 < 3 ? '33%' : '53%');
  if ({json.dumps(full_damage)}) border.style.borderColor = colour;
  requestAnimationFrame(paint);
}}
if ({json.dumps(moving)}) requestAnimationFrame(paint);
if ({json.dumps(probe)}) {{
  const loads = Number(localStorage.getItem('loads') || 0) + 1;
  localStorage.setItem('loads', String(loads));
  const mark = document.createElement('div');
  mark.style.cssText = 'left:85%;width:10%;background:' + (loads === 1 ? '#00ff00' : '#ff00ff');
  document.querySelector('section').appendChild(mark);
}}
if ({json.dumps(probe and not silent)}) {{
  const audio = new AudioContext();
  const wave = audio.createOscillator(), gain = audio.createGain();
  gain.gain.value = 0.1;
  wave.connect(gain).connect(audio.destination);
  wave.start();
  audio.resume();
}}
</script>""")
    return path.as_uri()


def read_frames(directory):
    # Decode only after the renderer has stopped. Sample inside each marker, away from edges.
    recording, = directory.glob('*.mp4')
    info = json.loads(subprocess.check_output([
        'ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
        'stream=codec_name,width,height:packet=pts_time,flags', '-of', 'json', str(recording),
    ]))
    if len(info['streams']) != 1 or any(info['streams'][0][k] != CANVAS[k] for k in ('width', 'height')):
        raise RuntimeError(f"Wrong recorded size {info['streams']}")
    if not info['packets'] or 'K' not in info['packets'][0]['flags']:
        raise RuntimeError('Recording did not start with a keyframe')
    # Packet order can differ from presentation order.
    times = sorted(float(packet['pts_time']) for packet in info['packets'])
    data = subprocess.check_output([
        'ffmpeg', '-v', 'error', '-threads', '3', '-filter_threads', '2', '-i', str(recording),
        '-map', '0:v:0', '-an',
        '-vf', 'scale=160:90:flags=area', '-pix_fmt', 'rgb24', '-fps_mode', 'passthrough',
        '-f', 'rawvideo', '-',
    ])
    stride = 160 * 90 * 3
    if not data or len(data) != len(times) * stride:
        raise RuntimeError('Missing or incomplete recording')
    return [memoryview(data)[i:i + stride] for i in range(0, len(data), stride)], times, info['streams'][0]['codec_name']


def audio_continuity(directory):
    recording, = directory.glob('*.mp4')
    timings = subprocess.check_output([
        'ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time',
        '-of', 'csv=p=0', str(recording),
    ], text=True)
    pts = [float(line.split(',')[0]) for line in timings.splitlines() if line]
    gaps = [b - a for a, b in zip(pts, pts[1:])]
    pcm = array.array('h', subprocess.check_output([
        'ffmpeg', '-v', 'error', '-i', str(recording), '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', '-',
    ]))
    # AAC carries 1024 samples at 48 kHz per packet. Check the signal as well as the timeline.
    peaks = [max(map(abs, pcm[i:i + 400])) for i in range(16000, len(pcm) - 800, 400)]
    if not peaks or max(peaks) < 500:
        raise RuntimeError('Missing recorded tone')
    silent = [i for i, peak in enumerate(peaks) if peak < 100]
    return dict(packetGaps=sum(gap > .032 for gap in gaps), largestGapMs=round(max(gaps) * 1000, 2),
                largestGapAt=round(pts[gaps.index(max(gaps))], 3),
                gapsAfterWarmup=sum(gap > .032 and t >= 2 for t, gap in zip(pts, gaps)),
                silent50ms=len(silent), minPeak=min(peaks),
                firstSilent=round(2 + silent[0]*.05, 2) if silent else None,
                lastSilentEnd=round(2 + (silent[-1]+1)*.05, 2) if silent else None,
                finalHalfSecondPeak=min(peaks[-10:]))


def marker(frame, box, fraction, height=.5):
    x = int((box['x'] + box['width'] * fraction) * 160 / CANVAS['width'])
    y = int((box['y'] + box['height'] * height) * 90 / CANVAS['height'])
    start = 3 * (y * 160 + x)
    return list(frame[start:start + 3])


def matches(rgb, colour):
    return max(abs(a - b) for a, b in zip(rgb, bytes.fromhex(colour))) < 32


def check_pattern(frames, count):
    # Sample the six testsrc2 bars in each camera tile. Avoid relying on the paint
    # counters alone: they also advance when a plane was uploaded incorrectly.
    colours = ['ff0000', '00ff00', 'ffff00', '0000ff', 'ff00ff', '00ffff']
    for i in range(count):
        box = rect(i, count)
        for index, frame in enumerate(frames):
            # The timer and overlays can obscure individual samples.
            hits = sum(any(matches(marker(frame, box, (j+.5)/6, y), colour)
                           for y in (.12, .18, .31)) for j, colour in enumerate(colours))
            if hits < 5:
                raise RuntimeError(f'Wrong testsrc2 colours in camera {i}, frame {index}: {hits}/6')
    return len(frames) * count


def check_blend(frames, visible):
    # Exactly one side should be purple. Its previous location must show only the red page.
    states = []
    band = dict(x=0, y=0, width=CANVAS['width'], height=CANVAS['height'] * .30)
    for frame in frames:
        pair = [marker(frame, band, x) for x in (.40, .60)]
        cleared = [matches(rgb, 'ff0000') for rgb in pair]
        blended = [matches(rgb, '800080') for rgb in pair]
        if sum(blended) != visible - 1 or sum(cleared) != 3 - visible:
            raise RuntimeError(f'Wrong transparent overlap at frame {len(states)}: {pair}')
        states.append(blended[0])
    if visible == 2 and len(set(states)) != 2:
        raise RuntimeError('Blended patch did not move')
    return dict(frames=len(states), switches=sum(a != b for a, b in zip(states, states[1:])))


def check(frames, times, args, visible):
    result = []
    if len(frames) < 15:
        raise RuntimeError('Too few recorded frames')
    for i in range(args.count):
        box = rect(i, args.count)
        target = COLOURS[0 if args.layout == 'shared' else i]
        if args.navigate and i == 1 and visible == 2:
            target = COLOURS[2]
        ids = [marker(frame, box, .32) for frame in frames]
        hits = sum(matches(rgb, target) for rgb in ids)
        if hits != (len(frames) if i < visible else 0):
            raise RuntimeError(f'Wrong page {i} in recording, {hits}/{len(frames)} matches, last RGB {ids[-1]}')
        if i < visible:
            levels = [marker(frame, box, .67)[1] for frame in frames]
            changes = sum(abs(a - b) > 14 for a, b in zip(levels, levels[1:]))
            if not args.static and changes == 0:
                raise RuntimeError(f'Frozen marker for page {i}')
            result.append(round(changes / (times[-1] - times[0]), 2))
    return result


def motion(frames, times, count, visible):
    # The grey patch advances 30 levels on each requestAnimationFrame, wrapping at eight.
    # A repeated value can hide a full turn, so the advance rate is a lower bound.
    pages = []
    for i in range(visible):
        box = rect(i, count)
        values = [marker(frame, box, .67)[1] for frame in frames]
        phases = [max(0, min(7, round((value - 20) / 30))) for value in values]
        steps = [(b - a) % 8 for a, b in zip(phases, phases[1:])]
        changes = [times[0]] + [pts for pts, step in zip(times[1:], steps) if step] + [times[-1]]
        pages.append(dict(advancesPerSecond=round(sum(steps) / (times[-1] - times[0]), 2),
                          repeats=steps.count(0), jumps=sum(step > 1 for step in steps),
                          peakStep=max(steps), longestHoldMs=round(max(b-a for a, b in zip(changes, changes[1:]))*1000, 2),
                          maxQuantizationError=max(abs(value - 20 - phase*30) for value, phase in zip(values, phases))))
    return pages


def lifecycle(directory, frames, args):
    # The solid colour in the same snapshot identifies the exact frame of the cut.
    box = rect(1, 2)
    gate = [matches(marker(frame, GATE, .5), 'ffff00') for frame in frames]
    reveal = max(i for i, on in enumerate(gate) if not on) + 1
    if not any(gate[:reveal - 30]) or len(frames) - reveal < 25:
        raise RuntimeError('Missing visibility transition')
    colours = [marker(frame, box, .32) for frame in frames[reveal:]]
    target = COLOURS[2] if args.navigate else COLOURS[1]
    first = next(i for i, rgb in enumerate(colours) if matches(rgb, target))
    stale = sum(matches(rgb, COLOURS[1]) for rgb in colours) if args.navigate else 0
    initial = marker(frames[gate.index(True) + 45], box, .90)
    final = marker(frames[-1], box, .90)
    reloaded = args.shutdown and not args.audio_only
    if not matches(initial, '00ff00') or (not args.navigate and not matches(final, 'ff00ff' if reloaded else '00ff00')):
        raise RuntimeError(f'Unexpected page lifetime markers {initial} -> {final}')
    path, = directory.glob('*.mp4')
    pcm = array.array('h', subprocess.check_output([
        'ffmpeg', '-v', 'error', '-i', str(path), '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', '-',
    ]))
    peaks = [max(map(abs, window)) for window in (pcm[12000:16000], pcm[-32000:-28000], pcm[-8000:-4000])]
    if args.silent:
        if max(peaks) > 100:
            raise RuntimeError(f'Audio from silent page {peaks}')
    elif min(peaks[0], peaks[2]) < 500 or (peaks[1] > 100) != args.audio_only:
        raise RuntimeError(f'Unexpected browser audio before, during and after hide {peaks}')
    return dict(firstFrameOffset=first, staleFrames=stale, firstRGB=colours[0],
                beforeRGB=initial, afterRGB=final, audioPeaks=peaks)


def drive(args, directory):
    command = [args.runtime, '-', '--control', '--quiet', '--dir', str(directory)]
    env = os.environ.copy()
    if args.video:
        command.extend(['--source', str(args.plugin.resolve())])
        env['CTV_AGENT_NATIVE_INPUTS'] = str(args.video.resolve().parent / '{streamId}.mp4')
    layers = {}
    full = rect(0, 1)
    encoding = dict(CANVAS, videoKbps=args.video_kbps)
    if args.encoder:
        encoding['encoder'] = args.encoder
    if args.video:
        cameras, pictures = [], []
        for i in range(args.cameras):
            box = rect(i, args.cameras)
            name = 'video' if not i else f'video-{i}'
            props = dict(organisationId='00000000-0000-0000-0000-000000000000',
                         streamId=args.video.stem, size=dict(width=box['width'], height=box['height']), video=True)
            cameras.append(dict(id=name, kind='ctv-stream', size=props['size'], props=props))
            pictures.append(item(name, name, box))
        layers['camera'] = (cameras, pictures)
    for i in range(args.count):
        layer = f'layer-{i}' if args.layout == 'stack' else 'overlay'
        sources, items = layers.setdefault(layer, ([], []))
        box = rect(i, args.count)
        viewport = full if args.layout == 'stack' else box
        source = 'page' if args.layout in ('shared', 'stack') else f'page-{i}'
        if i == 0 or args.layout != 'shared':
            content = box if args.layout == 'stack' else dict(box, x=0, y=0)
            probe = (args.lifecycle and i == 1) or (args.tone and i == 0)
            url = page(directory / f'page-{i}.html', i, content, not args.static, probe, args.silent,
                       args.overlap, args.full_damage)
            sources.append(dict(id=source, kind='browser',
                                size=dict(width=viewport['width'], height=viewport['height']),
                                props=dict(url=url, shutdownWhenHidden=args.shutdown)))
            if probe:
                sources[-1]['audio'] = dict(balance=0, filters=[], monitor='off', mono=False, muted=False,
                                            syncOffsetMs=0, tracks=[1], volumeDb=0)
        items.append(item(i, source, viewport))
    if not layers:
        layers['empty'] = ([], [])
    if args.lifecycle:
        sources, items = layers['layer-1']
        sources.append(dict(id='gate', kind='color', props=dict(color='#ffff00'), size=dict(width=128, height=64)))
        items.append(item('gate', 'gate', GATE))

    proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)
    reports = []
    opened = []
    first_interval = []
    started = threading.Event()
    recording = threading.Event()
    stopped = threading.Event()
    errors = []

    def read():
        for line in proc.stdout:
            event = json.loads(line)
            if args.verbose:
                print(event, flush=True)
            if event['type'] == 'outputs':
                if 'bench' in event['outputs']:
                    recording.set()
                    if event['outputs']['bench']['phase'] == 'open' and not opened:
                        opened.append(time.monotonic())
                elif recording.is_set():
                    stopped.set()
            if event['type'] == 'stats':
                if not first_interval:
                    first_interval.append(time.monotonic() - event['stats']['seconds'])
                reports.append(event['stats'])
                started.set()
            if (event['type'] == 'error' or event.get('status', {}).get('phase') == 'error'
                    or event.get('status', {}).get('sourceErrors')):
                errors.append(event)

    def send(**event):
        print(json.dumps(event), file=proc.stdin, flush=True)

    def update(revision, visible):
        for layer, (sources, items) in layers.items():
            if layer == 'camera' and revision > 1:
                continue
            for entry in items:
                if entry['sourceId'] == 'gate':
                    entry['visible'] = visible == args.count
                else:
                    entry['visible'] = layer == 'camera' or int(entry['id'][5:]) < visible
            audio = ['page'] if args.audio_only and layer == 'layer-1' else []
            scene = dict(id='main', items=items, audio=audio)
            snapshot = dict(id=layer, revision=revision, canvas=CANVAS, activeScene='main',
                            sources=sources, scenes=[scene])
            send(type='stream', layer=layer, message=dict(kind='update', snapshot=snapshot))

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    try:
        outputs = [] if args.render_only else [dict(id='bench', kind='record', directory=str(directory))]
        send(type='configure', statsSeconds=1, encoding=encoding, outputs=outputs)
        send(type='layers', layers=list(layers))
        for index, layer in enumerate(layers):
            send(type='stream', layer=layer, message=dict(kind='setup', id=layer, canvas=CANVAS,
                                                         assets=dict(version='v', entries=[]), serve={}))
            if args.serial_start and index == 0 and not started.wait(5):
                raise RuntimeError('First layer failed to start')
        update(1, args.count)
        expected = sum(len(sources) for sources, _ in layers.values())
        deadline = time.monotonic() + 10
        time.sleep(3)
        while True:
            ready = {key for report in reports for key, row in report.get('sources', {}).items() if row['fps'] > 0}
            if errors or proc.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError(f'Missing source paints, {ready} of {expected}, errors {errors}')
            if len(ready) == expected and reports and (args.render_only or opened):
                break
            time.sleep(.1)
        hidden = args.visible < args.count
        if hidden:
            update(2, args.visible)
            if args.navigate:
                time.sleep(.5)
                url = page(directory / 'next.html', 2, rect(1, 2), not args.static, True, args.silent)
                layers['layer-1'][0][0]['props']['url'] = url
                update(3, args.visible)
        time.sleep(2)
        tree = sample(proc.pid)
        reports.clear()
        start_wakes = wakeups(proc.pid)
        started_measurement = time.monotonic()
        activity = []
        usage = measure(proc.pid, args.seconds, activity=activity)
        measured = reports.copy()
        elapsed = time.monotonic() - started_measurement
        end_wakes = wakeups(proc.pid)
        if args.verbose:
            print(dict(measuredUsage=usage, reportCount=len(measured)), flush=True)
        # The first report may include time before sampling. Allow for centisecond rounding.
        if sum(r['seconds'] for r in measured[1:]) > elapsed + .005 * len(measured):
            raise RuntimeError('Overlapping stats intervals, check for duplicate pipelines')
        if len(measured) < args.seconds - 1 or errors:
            raise RuntimeError(f'Missing stats or runtime errors {errors}')
        if hidden:
            update(4, args.count)
            time.sleep(2)
        # End the recording before disposing the layers. EOF can include a cleared final frame.
        if not args.render_only:
            recording_time = time.monotonic() - opened[0]
            pipeline_time = time.monotonic() - first_interval[0]
            send(type='configure', statsSeconds=1, encoding=encoding, outputs=[])
            if not stopped.wait(5):
                raise RuntimeError('Recording did not stop')
    finally:
        stopping = time.monotonic()
        proc.stdin.close()
        try:
            if args.sample_hang:
                try:
                    proc.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    subprocess.run(['sample', str(proc.pid), '2', '2', '-file', str(args.sample_hang)],
                                   timeout=12, check=False)
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            if os.name == 'nt':
                import psutil
                # Chromium helpers briefly retain their cache files after a forced exit.
                helpers = psutil.Process(proc.pid).children(recursive=True)
            proc.kill()
            proc.wait()
            if os.name == 'nt':
                psutil.wait_procs(helpers, timeout=5)
            raise
        reader.join()
        if proc.returncode or errors:
            raise RuntimeError(f'renderer exited {proc.returncode}, errors {errors}')
    shutdown = time.monotonic() - stopping
    result = dict(encoding=encoding, encoder=measured[-1].get('encoder'), seconds=args.seconds,
                  serialStart=args.serial_start, count=args.count, visible=args.visible, layout=args.layout, static=args.static,
                  shutdownWhenHidden=args.shutdown, video=bool(args.video), cameras=args.cameras if args.video else 0,
                  hwDecode=env.get('VIGNETTE_HW_DECODE'), processes=len(tree),
                  cpu=round(sum(u['cpu'] for u in usage.values()), 2),
                  rssMiB=round(sum(u['medianMiB'] for u in usage.values()), 1),
                  usage=usage, shutdownSeconds=round(shutdown, 3), renderOnly=args.render_only)
    if not args.render_only:
        frames, times, codec = read_frames(directory)
        if args.encoder and args.encoder not in ('h264', 'hevc') and args.encoder != result['encoder']:
            raise RuntimeError(f"Unexpected encoder {result['encoder']}")
        if codec != ('hevc' if (args.encoder or '').startswith('hevc') or args.encoder == 'libx265' else 'h264'):
            raise RuntimeError(f'Unexpected recorded video codec {codec}')
        result['codec'] = codec
        result['recordedSeconds'] = round(times[-1] - times[0], 3)
        # The open report can lag the first encoded PTS. Estimate the pipeline start from stats as well.
        result['openToStopSeconds'] = round(recording_time, 3)
        result['pipelineMinusRecordingMs'] = round(1000 * (pipeline_time - (times[-1] - times[0])), 1)
        end = times[-1] - (3 if hidden else .5)
        # Overloaded encoders can truncate seconds of the tail. Never include the opening
        # blank frames in the identity check when that makes the recording shorter.
        start = max(times[0] + 2, end - args.seconds + 1)
        indexes = [i for i, pts in enumerate(times) if start <= pts <= end]
        window = [times[i] for i in indexes]
        result['markerChangesPerSecond'] = check([frames[i] for i in indexes], window, args, args.visible)
        if not args.static:
            result['motion'] = motion([frames[i] for i in indexes], window, args.count, args.visible)
        if args.check_pattern:
            result['checkedPictures'] = check_pattern([frames[i] for i in indexes], args.cameras)
        result['recordedFps'] = round((len(window) - 1) / (window[-1] - window[0]), 2)
        result['longestGapMs'] = round(1000 * max(b - a for a, b in zip(window, window[1:])), 2)
        result['outputDrops'] = sum(r['outputs']['bench']['dropped'] for r in measured)
        if hidden:
            result['afterReveal'] = check(frames[-25:], times[-25:], args, args.count)
        if args.overlap:
            result['overlap'] = check_blend([frames[i] for i in indexes], args.visible)
            if hidden:
                result['revealedOverlap'] = check_blend(frames[-25:], args.count)
        if args.lifecycle:
            result['lifecycle'] = lifecycle(directory, frames, args)
        if args.tone:
            result['audio'] = audio_continuity(directory)
    for key in ('fps', 'encodedFps', 'drawMs', 'readbackMs', 'encodeMs'):
        result[key] = round(statistics.mean(r[key] for r in measured), 3)
    for key in ('drawMaxMs', 'readbackMaxMs', 'encodeMaxMs'):
        result[key] = max(r[key] for r in measured)
    result['intervals'] = [{k: r[k] for k in ('seconds', 'fps', 'encodedFps', 'lateFrames', 'droppedFrames',
                                               'drawMaxMs', 'readbackMaxMs', 'encodeMaxMs')} for r in measured]
    if activity:
        result['systemVideoServices'] = activity
    if start_wakes is not None and end_wakes is not None:
        result['rendererInterruptWakeupsPerSecond'] = round((end_wakes - start_wakes) / elapsed, 1)
    for key in ('lateFrames', 'droppedFrames', 'audioDropped'):
        result[key] = sum(r[key] for r in measured)
    result['intervalSeconds'] = round(sum(r['seconds'] for r in measured), 2)
    result['audioLateBlocks'] = sum(r['audioLateBlocks'] for r in measured)
    result['paintFps'] = {key: round(statistics.mean(r['sources'][key]['fps'] for r in measured), 2)
                          for key in sorted(ready)}
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime', default=os.getenv('AGENT_VIGNETTE_NATIVE',
                        'target/native-lab/vignette-native.app/Contents/MacOS/vignette-native'))
    parser.add_argument('--count', type=int, default=4, help='0 to 64 browser layers or placements')
    parser.add_argument('--format', default='720p30',
                        choices=['720p30', '720p60', '1080p30', '1080p60', '2160p30', '2160p60'])
    parser.add_argument('--video-kbps', type=int, help='default 35000 at 4K, 6000 otherwise')
    parser.add_argument('--encoder', choices=['h264', 'hevc', 'h264_videotoolbox', 'hevc_videotoolbox', 'libx264', 'libx265',
                                              'h264_amf', 'hevc_amf', 'h264_nvenc', 'h264_qsv', 'h264_mf'],
                        help='override the encoder for a local recording')
    parser.add_argument('--render-only', action='store_true', help='composite without readback, encoding or recording')
    parser.add_argument('--layout', choices=['tiles', 'stack', 'shared'], default='stack',
                        help='independent tiles, full transparent layers, or placements of one shared page')
    parser.add_argument('--static', action='store_true')
    parser.add_argument('--overlap', action='store_true', help='check moving translucent pixels over a red page')
    parser.add_argument('--full-damage', action='store_true', help='animate a full-viewport border as well as the patch')
    parser.add_argument('--serial-start', action='store_true', help='wait for the first pipeline before other setups')
    parser.add_argument('--shutdown', action='store_true', help='close pages when hidden')
    parser.add_argument('--lifecycle', action='store_true', help='probe reveal timing, page reload and sound in two layers')
    parser.add_argument('--silent', action='store_true', help='omit Web Audio during the lifetime probe')
    parser.add_argument('--tone', action='store_true', help='record a tone and measure packet and signal gaps')
    parser.add_argument('--audio-only', action='store_true', help='keep the hidden page on the audio bus in --lifecycle')
    parser.add_argument('--navigate', action='store_true', help='change the hidden page URL during --lifecycle')
    parser.add_argument('--visible', type=int, help='hide the other pages after warmup and restore after timing')
    parser.add_argument('--seconds', type=int, default=8)
    parser.add_argument('--video', type=Path, help='local <stream UUID>.mp4 under the browser layers')
    parser.add_argument('--cameras', type=int, choices=[1, 2, 4, 8, 16], default=1,
                        help='independent players of --video tiled under the pages')
    parser.add_argument('--check-pattern', action='store_true', help='check testsrc2 colours in each recorded camera')
    parser.add_argument('--plugin', type=Path, default=Path('target/debug/examples/native_source'))
    parser.add_argument('--verbose', action='store_true')
    parser.add_argument('--sample-hang', type=Path, help='on macOS, sample a slow shutdown to this file')
    args = parser.parse_args()
    height, rate = map(int, args.format.split('p'))
    CANVAS.update(width=height * 16 // 9, height=height, frameRate=rate)
    if args.video_kbps is None:
        args.video_kbps = 35000 if height == 2160 else 6000
    if not 0 <= args.count <= len(COLOURS):
        parser.error('choose between 0 and 64 pages')
    if args.render_only and args.encoder:
        parser.error('--encoder needs a recording')
    if args.cameras != 1 and not args.video:
        parser.error('--cameras needs --video')
    if args.check_pattern and (not args.video or args.render_only):
        parser.error('--check-pattern needs a testsrc2 video and a recording')
    if args.lifecycle:
        if args.render_only:
            parser.error('--lifecycle needs a recording')
        args.count, args.visible, args.layout = 2, 1, 'stack'
    elif args.audio_only or args.navigate or args.silent:
        parser.error('--silent, --audio-only and --navigate require --lifecycle')
    if args.visible is None:
        args.visible = args.count
    if args.overlap and (args.lifecycle or args.render_only or args.static or args.layout != 'stack'
                         or args.count != 2 or args.visible == 0):
        parser.error('--overlap needs two animated recorded layers with at least one visible')
    if args.full_damage and (args.static or args.lifecycle):
        parser.error('--full-damage needs animated pages outside the lifetime probe')
    if args.tone and (args.lifecycle or args.render_only or not args.visible):
        parser.error('--tone needs a recorded layout with a visible page, separate from --lifecycle')
    if args.seconds < 3 or not 0 <= args.visible <= args.count:
        parser.error('use at least 3 seconds and a visible count between zero and count')
    with tempfile.TemporaryDirectory() as directory:
        print(json.dumps(drive(args, Path(directory)), indent=2))
