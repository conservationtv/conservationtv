"""Drive local browser overlays through Vignette's control and recording paths."""
import argparse
import json
import os
import statistics
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from bench import measure, sample

CANVAS = dict(width=1280, height=720, frameRate=30)
COLOURS = ['e63939', '33da45', '3354eb', 'f5de25', 'e339d3', '20dce6', 'f38a20', '8535ca']


def rect(index, count):
    cols = 1 if count == 1 else 2 if count <= 4 else 4
    rows = (count + cols - 1) // cols
    width, height = 1280 // cols, 720 // rows
    return dict(x=index % cols * width, y=index // cols * height, width=width, height=height)


def item(index, source, frame, visible=True):
    placement = dict(destination=frame, sourceCrop=dict(top=0, left=0, bottom=0, right=0),
                     alignment=dict(horizontal='center', vertical='center'), fit='stretch')
    return dict(id=f'item-{index}', sourceId=source, frame=frame, placement=placement,
                visible=visible, opacity=1, rotation=0)


def page(path, index, box, moving):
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
function paint() {{
  const grey = 20 + (i++ % 8) * 30;
  document.getElementById('tick').style.background = 'rgb(' + [grey,grey,grey] + ')';
  requestAnimationFrame(paint);
}}
if ({json.dumps(moving)}) requestAnimationFrame(paint);
</script>""")
    return path.as_uri()


def read_frames(directory):
    # Decode only after the renderer has stopped. Sample inside each marker, away from edges.
    recording, = directory.glob('*.mp4')
    data = subprocess.check_output([
        'ffmpeg', '-v', 'error', '-i', str(recording), '-map', '0:v:0', '-an',
        '-vf', 'scale=160:90:flags=area', '-pix_fmt', 'rgb24', '-fps_mode', 'passthrough',
        '-f', 'rawvideo', '-',
    ])
    stride = 160 * 90 * 3
    if not data or len(data) % stride:
        raise RuntimeError('Missing or incomplete recording')
    return [memoryview(data)[i:i + stride] for i in range(0, len(data), stride)]


def marker(frame, box, fraction):
    x = int((box['x'] + box['width'] * fraction) / 8)
    y = int((box['y'] + box['height'] / 2) / 8)
    start = 3 * (y * 160 + x)
    return list(frame[start:start + 3])


def check(frames, args, visible):
    result = []
    if len(frames) < 15:
        raise RuntimeError('Too few recorded frames')
    for i in range(args.count):
        box = rect(i, args.count)
        target = bytes.fromhex(COLOURS[0 if args.layout == 'shared' else i])
        ids = [marker(frame, box, .32) for frame in frames]
        hits = sum(max(abs(a - b) for a, b in zip(rgb, target)) < 32 for rgb in ids)
        if hits != (len(frames) if i < visible else 0):
            raise RuntimeError(f'Wrong page {i} in recording, {hits}/{len(frames)} matches, last RGB {ids[-1]}')
        if i < visible:
            levels = [marker(frame, box, .67)[1] for frame in frames]
            changes = sum(abs(a - b) > 14 for a, b in zip(levels, levels[1:]))
            if not args.static and changes == 0:
                raise RuntimeError(f'Frozen marker for page {i}')
            result.append(round(30 * changes / (len(levels) - 1), 2))
    return result


def drive(args, directory):
    command = [args.runtime, '-', '--control', '--quiet', '--dir', str(directory)]
    env = os.environ.copy()
    if args.video:
        command.extend(['--source', str(args.plugin.resolve())])
        env['CTV_AGENT_NATIVE_INPUTS'] = str(args.video.resolve().parent / '{streamId}.mp4')
    layers = {}
    full = rect(0, 1)
    if args.video:
        props = dict(organisationId='00000000-0000-0000-0000-000000000000',
                     streamId=args.video.stem, size=dict(width=1280, height=720), video=True)
        camera = dict(id='video', kind='ctv-stream', size=props['size'], props=props)
        layers['camera'] = ([camera], [item('video', 'video', full)])
    for i in range(args.count):
        layer = f'layer-{i}' if args.layout == 'stack' else 'overlay'
        sources, items = layers.setdefault(layer, ([], []))
        box = rect(i, args.count)
        viewport = full if args.layout == 'stack' else box
        source = 'page' if args.layout in ('shared', 'stack') else f'page-{i}'
        if i == 0 or args.layout != 'shared':
            content = box if args.layout == 'stack' else dict(box, x=0, y=0)
            url = page(directory / f'page-{i}.html', i, content, not args.static)
            sources.append(dict(id=source, kind='browser',
                                size=dict(width=viewport['width'], height=viewport['height']),
                                props=dict(url=url, shutdownWhenHidden=args.shutdown)))
        items.append(item(i, source, viewport))

    proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)
    reports = []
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
                elif recording.is_set():
                    stopped.set()
            if event['type'] == 'stats':
                reports.append(event['stats'])
                started.set()
            if event['type'] == 'error' or event.get('status', {}).get('phase') == 'error':
                errors.append(event)

    def send(**event):
        print(json.dumps(event), file=proc.stdin, flush=True)

    def update(revision, visible):
        for layer, (sources, items) in layers.items():
            if layer == 'camera' and revision > 1:
                continue
            for entry in items:
                entry['visible'] = layer == 'camera' or int(entry['id'][5:]) < visible
            scene = dict(id='main', items=items, audio=[])
            snapshot = dict(id=layer, revision=revision, canvas=CANVAS, activeScene='main',
                            sources=sources, scenes=[scene])
            send(type='stream', layer=layer, message=dict(kind='update', snapshot=snapshot))

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    try:
        send(type='configure', statsSeconds=1, encoding=CANVAS,
             outputs=[dict(id='bench', kind='record', directory=str(directory))])
        send(type='layers', layers=list(layers))
        for index, layer in enumerate(layers):
            send(type='stream', layer=layer, message=dict(kind='setup', id=layer, canvas=CANVAS,
                                                         assets=dict(version='v', entries=[]), serve={}))
            if args.serial_start and index == 0 and not started.wait(5):
                raise RuntimeError('First layer failed to start')
        update(1, args.count)
        time.sleep(3)
        expected = sum(len(sources) for sources, _ in layers.values())
        ready = {key for report in reports for key, row in report.get('sources', {}).items() if row['fps'] > 0}
        if len(ready) != expected or errors:
            raise RuntimeError(f'Missing source paints, {ready} of {expected}, errors {errors}')
        hidden = args.visible < args.count
        if hidden:
            update(2, args.visible)
        time.sleep(2)
        tree = sample(proc.pid)
        reports.clear()
        usage = measure(proc.pid, args.seconds)
        measured = reports.copy()
        if sum(r['seconds'] for r in measured) > args.seconds + 1.2:
            raise RuntimeError('Overlapping stats intervals, check for duplicate pipelines')
        if len(measured) < args.seconds - 1 or errors:
            raise RuntimeError(f'Missing stats or runtime errors {errors}')
        if hidden:
            update(3, args.count)
            time.sleep(2)
        # End the recording before disposing the layers. EOF can include a cleared final frame.
        send(type='configure', statsSeconds=1, encoding=CANVAS, outputs=[])
        if not stopped.wait(5):
            raise RuntimeError('Recording did not stop')
    finally:
        stopping = time.monotonic()
        proc.stdin.close()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            raise
        reader.join()
        if proc.returncode or errors:
            raise RuntimeError(f'renderer exited {proc.returncode}, errors {errors}')
    shutdown = time.monotonic() - stopping
    frames = read_frames(directory)
    end = -90 if hidden else -15
    motion = check(frames[end - (args.seconds - 1) * 30:end], args, args.visible)
    result = dict(serialStart=args.serial_start, count=args.count, visible=args.visible, layout=args.layout, static=args.static,
                  shutdownWhenHidden=args.shutdown, video=bool(args.video), processes=len(tree),
                  cpu=round(sum(u['cpu'] for u in usage.values()), 2),
                  rssMiB=round(sum(u['medianMiB'] for u in usage.values()), 1),
                  usage=usage, shutdownSeconds=round(shutdown, 3), markerChangesPerSecond=motion)
    if hidden:
        result['afterReveal'] = check(frames[-25:], args, args.count)
    for key in ('fps', 'encodedFps', 'drawMs', 'readbackMs', 'encodeMs'):
        result[key] = round(statistics.mean(r[key] for r in measured), 3)
    for key in ('lateFrames', 'droppedFrames', 'audioDropped'):
        result[key] = sum(r[key] for r in measured)
    result['paintFps'] = {key: round(statistics.mean(r['sources'][key]['fps'] for r in measured), 2)
                          for key in sorted(ready)}
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime', default=os.getenv('AGENT_VIGNETTE_NATIVE',
                        'target/native-lab/vignette-native.app/Contents/MacOS/vignette-native'))
    parser.add_argument('--count', type=int, default=4, choices=[1, 2, 4, 8])
    parser.add_argument('--layout', choices=['tiles', 'stack', 'shared'], default='stack',
                        help='independent tiles, full transparent layers, or placements of one shared page')
    parser.add_argument('--static', action='store_true')
    parser.add_argument('--serial-start', action='store_true', help='wait for the first pipeline before other setups')
    parser.add_argument('--shutdown', action='store_true', help='close pages when hidden')
    parser.add_argument('--visible', type=int, help='hide the other pages after warmup and restore after timing')
    parser.add_argument('--seconds', type=int, default=8)
    parser.add_argument('--video', type=Path, help='local <stream UUID>.mp4 under the browser layers')
    parser.add_argument('--plugin', type=Path, default=Path('target/debug/examples/native_source'))
    parser.add_argument('--verbose', action='store_true')
    args = parser.parse_args()
    if args.visible is None:
        args.visible = args.count
    if args.seconds < 3 or not 0 <= args.visible <= args.count:
        parser.error('use at least 3 seconds and a visible count between zero and count')
    with tempfile.TemporaryDirectory() as directory:
        print(json.dumps(drive(args, Path(directory)), indent=2))
