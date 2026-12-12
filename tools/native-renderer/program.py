"""Measure a live camera grid through the real agent, its loopback MediaMTX and local pages."""
import argparse
import contextlib
import json
import os
import queue
import signal
import socket
import statistics
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pages
from bench import measure


def stop(proc):
    if proc.poll() is None:
        if os.name == 'nt':
            proc.terminate()
        else:
            proc.send_signal(signal.SIGINT)
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def publish(video, port, i):
    # Remux the prerecorded video in real time. Only the first camera has audio.
    stream = f'00000000-0000-4000-8000-{i:012}'
    command = ['ffmpeg', '-nostdin', '-v', 'error', '-re', '-stream_loop', '-1', '-i', str(video)]
    if i == 0:
        command += ['-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000', '-map', '0:v:0',
                    '-map', '1:a:0', '-c:a', 'aac', '-b:a', '96k']
    else:
        command += ['-map', '0:v:0', '-an']
    return subprocess.Popen([*command, '-c:v', 'copy', '-f', 'flv', f'rtmp://127.0.0.1:{port}/inputs/{stream}'])


def probe(path, codec, width, height):
    data = json.loads(subprocess.check_output([
        'ffprobe', '-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', str(path)
    ], timeout=15))
    streams = data.get('streams', [])
    if (sorted(s['codec_name'] for s in streams) != ['aac', codec] or
            not any((s.get('width'), s.get('height')) == (width, height) for s in streams)):
        raise RuntimeError(f'Unexpected tracks in {path.name}: {streams}')
    return streams


def drive(args, directory):
    height, fps = map(int, args.format.split('p'))
    width = height * 16 // 9
    pages.CANVAS.update(width=width, height=height, frameRate=fps)
    encoding = dict(width=width, height=height, fps=fps, keyframeSeconds=2,
                    bitrateKbps=35000 if height == 2160 else 6000)
    files = [directory / f'overlay-{i}.html' for i in range(args.count)]
    for i, file in enumerate(files):
        pages.page(file, i, pages.rect(i, args.count), True)
    env = dict(os.environ, AGENT_VIGNETTE_NATIVE=str(args.runtime.resolve()), AGENT_NATIVE_VIDEO_CODEC=args.codec)
    agent = directory / 'agent'
    child = subprocess.Popen([str(args.agent), str(agent), json.dumps(encoding), *map(str, files)],
                             env=env, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    replies = queue.Queue()

    def reader():
        for line in child.stdout:
            replies.put(line)
        replies.put(None)

    thread = threading.Thread(target=reader)
    thread.start()

    def command(value=None):
        if value:
            print(value, file=child.stdin, flush=True)
        line = replies.get(timeout=25)
        if not line:
            raise RuntimeError(f'Agent stopped at {value}')
        reply = json.loads(line)
        if value and value != 'stats' and reply.get('done') != value:
            raise RuntimeError(f'Unexpected reply to {value}: {reply}')
        return reply

    preview = directory / 'preview.mp4'
    publishers = []
    activity, tree_changes = [], []
    try:
        with contextlib.ExitStack() as stack:
            ports = command()['ready']

            def camera(i):
                proc = publish(args.video.resolve(), ports['rtmp'], i)
                stack.callback(stop, proc)
                return proc

            publishers = [camera(i) for i in range(args.cameras)]
            time.sleep(.7)
            if any(p.poll() is not None for p in publishers):
                raise RuntimeError('Camera publication failed')
            command(f'start {args.cameras}')
            if args.preview:
                if not args.early_preview:
                    # Measure a viewer joining the live programme. The startup
                    # transition from the offline segment is a separate case.
                    command('stats')
                with socket.socket() as sock:
                    sock.bind(('127.0.0.1', 0))
                    port = sock.getsockname()[1]
                output = stack.enter_context(preview.open('wb'))
                receiver = subprocess.Popen([env['MOQ'], '--listen-tcp-bind', f'127.0.0.1:{port}', '--auth-public',
                                             'lab', '--broadcast', 'lab', 'export', 'fmp4'], stdout=output,
                                            env={k:v for k,v in env.items() if not k.startswith('MOQ_')})
                stack.callback(stop, receiver)
                time.sleep(.2)
                if receiver.poll() is not None:
                    raise RuntimeError('Preview receiver failed')
                command(f'preview {port}')
            # Begin on a five-second stats boundary after the first live keyframes.
            for _ in range(3):
                warm = command('stats')['stats']
                sources = warm.get('sources', {})
                if len(sources) == args.cameras + args.count and all(s['fps'] > 0 for s in sources.values()):
                    break
            else:
                raise RuntimeError(f'Missing source during warmup: {sources}')
            # An unused Chromium helper can retire about 30 s after boot. Keep
            # the same process-tree validity check even for multi-minute samples.
            for _ in range(args.settle // 5):
                command('stats')

            def tick(i):
                if args.reconnect:
                    if i == 4:
                        stop(publishers[0])
                    if i == 7:
                        publishers[0] = camera(0)

            def collect():
                return [command('stats')['stats'] for _ in range(args.seconds // 5)]

            with ThreadPoolExecutor(max_workers=1) as workers:
                reports = workers.submit(collect)
                usage = measure(child.pid, args.seconds, tick=tick, activity=activity, changes=tree_changes)
                stats = reports.result()
            if any(p.poll() is not None for p in publishers):
                raise RuntimeError('A camera stopped unexpectedly')
            if args.preview:
                if receiver.poll() is not None:
                    raise RuntimeError(f'Preview ended before the programme with status {receiver.returncode}')
                command('unpreview')
            closing = time.monotonic()
            command('stop')
            shutdown = time.monotonic() - closing
    finally:
        child.stdin.close()
        try:
            child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
            raise
        thread.join()
    if child.returncode:
        raise RuntimeError(f'Agent exited {child.returncode}')

    record = agent / 'record'
    recording, = record.glob('*.mp4')
    tracks = probe(recording, args.codec, width, height)
    frames, times, _ = pages.read_frames(record)
    # Exclude initial setup and the teardown edge when layers can be cleared.
    end = times[-1] - .5
    indexes = [i for i,t in enumerate(times) if max(3, end - args.seconds + 1) <= t <= end]
    window = [times[i] for i in indexes]
    images = [frames[i] for i in indexes]
    args.layout, args.navigate, args.static = 'stack', False, False
    changes = pages.check(images, window, args, args.count)
    result = dict(format=args.format, seconds=args.seconds, pages=args.count, cameras=args.cameras,
                  reconnect=args.reconnect, codec=args.codec, tracks=tracks, encoder=stats[-1].get('encoder'),
                  cpu=round(sum(v['cpu'] for v in usage.values()), 2) if usage else None,
                  rssMiB=round(sum(v['medianMiB'] for v in usage.values()), 1) if usage else None,
                  treeChanges=tree_changes,
                  usage=usage, systemVideoServices=activity, shutdownSeconds=round(shutdown, 3),
                  markerChangesPerSecond=changes, motion=pages.motion(images, window, args.count, args.count),
                  recordedFps=round((len(window)-1) / (window[-1]-window[0]), 2),
                  longestGapMs=round(1000*max(b-a for a,b in zip(window,window[1:])), 2),
                  audio=pages.audio_continuity(record), stats=stats)
    if args.preview:
        result['preview'] = probe(preview, args.codec, width, height)
        received, timestamps, _ = pages.read_frames(directory)
        duration = timestamps[-1] - timestamps[0]
        if duration < max(1, args.seconds-4):
            raise RuntimeError(f'Short preview at {duration:.2f}s')
        result['previewSeconds'] = round(duration, 2)
        result['previewFps'] = round((len(received)-1) / duration, 2)
        result['previewMotion'] = pages.check(received[-2*fps:], timestamps[-2*fps:], args, args.count)
    if args.check_pattern:
        result['checkedPictures'] = pages.check_pattern(images[-60:] if args.reconnect else images, args.cameras)
    for key in ('fps','encodedFps','drawMs','readbackMs','encodeMs'):
        result[key] = round(statistics.mean(s[key] for s in stats), 3)
    for key in ('lateFrames','droppedFrames','audioDropped','audioLateBlocks'):
        result[key] = sum(s[key] for s in stats)
    for name in ('record', 'program'):
        result[name+'Drops'] = sum(s['outputs'][name]['dropped'] for s in stats)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--agent', type=Path, default=Path('target/debug/examples/native_program'))
    parser.add_argument('--runtime', type=Path, default=os.getenv('AGENT_VIGNETTE_NATIVE'))
    parser.add_argument('--format', choices=['720p30','1080p30','1080p60','2160p30','2160p60'], default='1080p30')
    parser.add_argument('--codec', choices=['h264','hevc'], default='h264')
    parser.add_argument('--count', type=int, default=8)
    parser.add_argument('--cameras', type=int, choices=[1,4], default=4)
    parser.add_argument('--video', type=Path, required=True, help='local H.264 file, remuxed without its audio')
    parser.add_argument('--check-pattern', action='store_true', help='check a testsrc2 input in every tile')
    parser.add_argument('--preview', action='store_true', help='also export a local MoQ preview')
    parser.add_argument('--early-preview', action='store_true', help='subscribe at first open, including any standby transition')
    parser.add_argument('--reconnect', action='store_true', help='disconnect the sounding camera at four seconds for three seconds')
    parser.add_argument('--seconds', type=int, default=20)
    parser.add_argument('--settle', type=int, default=0, help='additional warmup in five-second intervals')
    args = parser.parse_args()
    if not args.runtime or not 1 <= args.count <= 64 or not args.video.is_file():
        parser.error('pass a runtime, 1 to 64 pages and a local video')
    if args.seconds < (15 if args.reconnect else 5) or args.seconds % 5:
        parser.error('choose a multiple of five seconds, at least 15 when reconnecting')
    if args.settle < 0 or args.settle % 5:
        parser.error('--settle must be a nonnegative multiple of five')
    if args.early_preview and not args.preview:
        parser.error('--early-preview requires --preview')
    with tempfile.TemporaryDirectory() as root:
        print(json.dumps(drive(args, Path(root)), indent=2))
