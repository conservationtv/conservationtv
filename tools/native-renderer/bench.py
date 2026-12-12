"""Measure a running agent tree or drive an isolated native renderer."""
import argparse
import array
import collections
import json
import os
import socket
import statistics
import subprocess
import tempfile
import threading
import time
from pathlib import Path


def sample(root):
    if os.name == 'nt':
        # psutil reads the Windows process table without starting PowerShell for each tick.
        import psutil

        if any(p.info['name'] in ('rustc.exe', 'cargo.exe', 'rust-lld.exe')
               for p in psutil.process_iter(['name'])):
            raise RuntimeError('Rust build detected, discard this run')
        parent = psutil.Process(root)
        rows = {}
        for process in [parent, *parent.children(recursive=True)]:
            try:
                with process.oneshot():
                    cpu = process.cpu_times()
                    rows[process.pid] = (process.ppid(), cpu.user + cpu.system,
                                         process.memory_info().rss // 1024, process.name().removesuffix('.exe'))
            except psutil.NoSuchProcess:
                if process.pid == root:
                    raise
        return rows
    rows = {}
    ps = subprocess.check_output(['ps', '-axo', 'pid=,ppid=,time=,rss=,comm='], text=True)
    for line in ps.splitlines():
        pid, parent, cpu, rss, command = line.split(None, 4)
        name = os.path.basename(command)
        if name in ('rustc', 'cargo', 'rust-lld'):
            raise RuntimeError('Rust build detected, discard this run')
        seconds = 0
        for part in cpu.split(':'):
            seconds = seconds * 60 + float(part)
        # macOS can briefly report a reaped helper as an empty zombie. A live PID
        # disappearing (even into this state) still invalidates the measurement.
        if name == '<defunct>' and not seconds and not int(rss):
            continue
        rows[int(pid)] = int(parent), seconds, int(rss), name
    tree = {root}
    while True:
        children = {pid for pid, row in rows.items() if row[0] in tree}
        if children <= tree:
            break
        tree.update(children)
    return {pid: rows[pid] for pid in tree}


def measure(root, seconds, tick=None):
    initial = sample(root)
    start = time.monotonic()
    memory = collections.defaultdict(list)
    for i in range(seconds):
        if tick:
            tick(i)
        time.sleep(max(0, start + i + 1 - time.monotonic()))
        current = sample(root)
        if initial.keys() != current.keys():
            added = [(pid, current[pid][3]) for pid in current.keys() - initial.keys()]
            gone = [(pid, initial[pid][3]) for pid in initial.keys() - current.keys()]
            raise RuntimeError(f'Process tree changed, discard this run (started {added}, exited {gone})')
        totals = collections.Counter()
        for _, _, rss, name in current.values():
            totals[name] += rss
        for name, rss in totals.items():
            memory[name].append(rss / 1024)
    elapsed = time.monotonic() - start
    cpu = collections.Counter()
    for pid, (_, used, _, name) in current.items():
        cpu[name] += 100 * (used - initial[pid][1]) / elapsed
    return {name: dict(cpu=round(cpu[name], 2), medianMiB=round(statistics.median(values), 1),
                       peakMiB=round(max(values), 1)) for name, values in memory.items()}


def audio_peak(directory):
    """Check the actual recording after shutdown, excluding warmup."""
    recording, = Path(directory).glob('*.mp4')
    samples = subprocess.check_output([
        'ffmpeg', '-v', 'error', '-i', str(recording), '-ss', '6', '-map', '0:a:0',
        '-ac', '1', '-ar', '8000', '-f', 's16le', '-',
    ])
    return max(map(abs, array.array('h', samples)))


def picture_samples(directory):
    """Read seven RGB samples across the upper quarter four times a second after warmup."""
    recording, = Path(directory).glob('*.mp4')
    pixels = subprocess.check_output([
        'ffmpeg', '-v', 'error', '-i', str(recording), '-ss', '6', '-map', '0:v:0',
        '-vf', 'fps=4,crop=iw:8:0:ih/4,scale=140:1:flags=area', '-pix_fmt', 'rgb24',
        '-f', 'rawvideo', '-',
    ])
    if not pixels or len(pixels) % 420:
        raise RuntimeError('Incomplete video samples')
    return [[list(pixels[start+i:start+i+3]) for i in range(30, 420, 60)]
            for start in range(0, len(pixels), 420)]


def drive(args, directory):
    canvas = dict(width=1280, height=720, frameRate=30)
    audio = dict(balance=0, filters=[], monitor='off', mono=False, muted=False,
                 syncOffsetMs=0, tracks=[1], volumeDb=0)
    video = args.mode != 'sound'
    cameras = ['camera', 'second', 'third', 'fourth'] if args.grid else ['camera']
    items = []
    width, height = (640, 360) if args.grid else (1280, 720)
    for index, camera in enumerate(cameras):
        rect = dict(x=index % 2 * width, y=index // 2 * height, width=width, height=height)
        placement = dict(destination=rect, sourceCrop=dict(top=0, left=0, bottom=0, right=0),
                         alignment=dict(horizontal='center', vertical='center'), fit='stretch')
        items.append(dict(id='picture-' + camera, sourceId=camera, frame=rect, placement=placement,
                          visible=True, opacity=1, rotation=0))
    scene = dict(id='main', items=items if video else [], audio=['camera'])
    env = dict(os.environ, CTV_AGENT_NATIVE_INPUTS=args.template)
    command = [args.runtime, '-', '--control', '--dir', directory, '--source', str(args.plugin.resolve())]
    proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)
    reports = []

    def read():
        for line in proc.stdout:
            event = json.loads(line)
            if args.verbose:
                print(event, flush=True)
            if event['type'] == 'stats':
                reports.append(event['stats'])

    def send(**event):
        print(json.dumps(event), file=proc.stdin, flush=True)

    def update(revision):
        size = dict(width=1280 if revision % 2 else 640, height=720 if revision % 2 else 360)
        stream = args.alternate if args.alternate and revision % 2 == 0 else args.stream
        props = dict(organisationId='00000000-0000-0000-0000-000000000000',
                     streamId=stream, size=size, video=video)
        sources = [dict(id=camera, kind='ctv-stream', size=size, props=props) for camera in cameras]
        sources[0]['audio'] = audio
        snapshot = dict(id='bench', revision=revision, canvas=canvas, activeScene='main',
                        sources=sources, scenes=[scene])
        send(type='stream', message=dict(kind='update', snapshot=snapshot))

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    try:
        send(type='configure', statsSeconds=1, encoding=canvas,
             outputs=[dict(id='bench', kind='record', directory=directory)])
        send(type='stream', message=dict(kind='setup', id='bench', canvas=canvas,
                                         assets=dict(version='v', entries=[]), serve={}))
        update(1)
        time.sleep(6)
        if not reports or not reports[-1]['encodedFps'] or not reports[-1]['audible']:
            raise RuntimeError('Missing encoded output or audio route during warmup')
        if video and not any(len(r['sources']) == len(cameras) and
                             all(v['fps'] > 0 for v in r['sources'].values()) for r in reports):
            raise RuntimeError('Missing camera frames during warmup')
        reports.clear()
        tick = (lambda i: update(i + 2)) if args.mode == 'resize' or args.alternate else None
        result = measure(proc.pid, args.seconds, tick)
        measured = reports.copy()
        if len(measured) < args.seconds - 1:
            raise RuntimeError('Missing renderer reports')
        for key in ('fps', 'encodedFps', 'audible'):
            result[key] = round(statistics.mean(r[key] for r in measured), 2)
        for key in ('lateFrames', 'droppedFrames', 'audioDropped'):
            result[key] = sum(r[key] for r in measured)
        result['sourceFps'] = [round(sum(v['fps'] for v in r.get('sources', {}).values()), 1)
                               for r in measured]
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
        if proc.returncode:
            raise RuntimeError(f'renderer exited {proc.returncode}')
    result['shutdownSeconds'] = round(time.monotonic() - stopping, 3)
    if args.check_audio:
        result['audioPeakS16'] = audio_peak(directory)
    if args.check_picture:
        result['rgb'] = picture_samples(directory)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pid', type=int)
    parser.add_argument('--seconds', type=int, default=20)
    parser.add_argument('--runtime', default=os.getenv('AGENT_VIGNETTE_NATIVE'))
    parser.add_argument('--plugin', type=Path, default=Path('target/debug/examples/native_source'))
    parser.add_argument('--template', default='rtmp://127.0.0.1:19350/inputs/{streamId}')
    parser.add_argument('--stream')
    parser.add_argument('--mode', choices=['steady', 'resize', 'sound'], default='steady')
    parser.add_argument('--stall', action='store_true', help='stall a local TCP probe until the renderer stops')
    parser.add_argument('--grid', action='store_true', help='render four independent players in a 2x2 grid')
    parser.add_argument('--alternate', help='switch to this second stream and back every second')
    parser.add_argument('--check-picture', action='store_true', help='sample RGB from the recording after timing')
    parser.add_argument('--check-audio', action='store_true', help='measure recorded peak with FFmpeg after sampling')
    parser.add_argument('--verbose', action='store_true')
    args = parser.parse_args()
    if args.seconds < 3:
        parser.error('measure for at least three seconds')
    if args.pid:
        data = measure(args.pid, args.seconds)
    elif args.runtime and args.stall:
        with socket.socket() as server, tempfile.TemporaryDirectory() as directory:
            server.bind(('127.0.0.1', 0))
            server.listen()
            args.stream = '00000000-0000-0000-0000-000000000000'
            args.template = f'tcp://127.0.0.1:{server.getsockname()[1]}?id={{streamId}}'
            args.mode = 'sound'
            data = drive(args, directory)
            server.settimeout(1)
            connection, _ = server.accept()
            connection.close()
    elif args.runtime and args.stream:
        with tempfile.TemporaryDirectory() as directory:
            data = drive(args, directory)
    else:
        parser.error('pass --pid or both --runtime and --stream')
    print(json.dumps(data, indent=2))
