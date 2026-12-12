import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';

const binary =
  process.env.AGENT_VIGNETTE_NATIVE ??
  fileURLToPath(new URL('../../target/native-lab/vignette-native.app/Contents/MacOS/vignette-native', import.meta.url));
type Action = { op: 'ordered' | 'reordered'; frames: number };
const mode = process.env.CLIP_MODE ?? 'hold';
if (!['hold', 'restart', 'loop'].includes(mode)) throw new Error('Expected hold, restart or loop');
const sound = process.env.CLIP_SOUND === '1';

// Measure sound in 10 ms windows to locate silence inside a loop and between restarts.
function tone(path: string) {
  const pcm = execFileSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'],
    { timeout: 5000 }
  );
  const windows = [];
  for (let i = 0; i + 960 <= pcm.length; i += 960) {
    let peak = 0;
    for (let j = i; j < i + 960; j += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(j)));
    windows.push(peak > 500 ? '1' : '0');
  }
  return windows.join('').replace(/^0+|0+$/g, '');
}

function boundaries(recording: string, frames: number, bug?: string) {
  const coloursSeen = colours(recording);
  if (bug === 'hold-first') coloursSeen.fill(coloursSeen.find(c => c !== 'other') ?? 'other');
  const sequence = coloursSeen.map(c => (c === 'blue' ? 'B' : c === 'red' ? 'R' : '-')).join('');
  const blue = [...sequence.matchAll(/B+/g)];
  const duration = frames / 12;
  const cycle = duration * 30;
  let valid = /R+B{3,}$/.test(sequence);
  if (mode === 'restart') valid = valid && /B{4,}R{5,}B{4,}$/.test(sequence);
  if (mode === 'loop') {
    // Only complete intervals count. The recording can end mid-frame.
    const complete = blue.filter(b => b.index + b[0].length < sequence.length);
    valid =
      complete.length >= 3 &&
      complete.every(
        (b, i) => b[0].length >= 2 && b[0].length <= 3 && Math.abs(b.index - complete[0]!.index - cycle * i) <= 1
      );
  }
  const audio = sound ? tone(recording) : '';
  const bursts = audio.split(/0{3,}/);
  const goodSound =
    !sound ||
    (bursts.length === (mode === 'restart' ? 2 : 1) &&
      bursts.every(b => b.length >= (mode === 'loop' ? 3 : 1) * duration * 100 - 8));
  if (process.env.CLIP_TRACE)
    console.error({ sequence, bursts: bursts.map(b => b.length), gaps: audio.match(/0+/g)?.map(s => s.length) });
  // Recording length can differ by a frame across identical replays.
  return {
    picture: valid ? 'blue' : blue.length ? 'wrong-timing' : 'missing-blue',
    audio: goodSound ? 'ok' : 'wrong-tone'
  };
}

function colours(path: string) {
  const rgb = execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-i',
      path,
      '-an',
      '-vf',
      'scale=1:1:flags=area',
      '-fps_mode',
      'passthrough',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      '-'
    ],
    { timeout: 5000 }
  );
  return Array.from({ length: rgb.length / 3 }, (_, i) =>
    rgb[i * 3 + 2]! > 200 ? 'blue' : rgb[i * 3]! > 200 ? 'red' : 'other'
  );
}

async function play(root: string, action: Action, bug?: string) {
  const dir = mkdtempSync(join(root, 'clip-'));
  try {
    const input = join(dir, 'clip.mp4');
    // In display order only the very last frame is blue.
    execFileSync(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `color=red:size=320x180:rate=12,drawbox=color=blue:t=fill:enable='eq(n,${action.frames - 1})'`,
        ...(sound ? ['-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000', '-c:a', 'aac'] : []),
        '-t',
        String(action.frames / 12),
        '-c:v',
        'libx264',
        '-threads',
        '1',
        '-g',
        '60',
        '-bf',
        action.op === 'ordered' ? '0' : '2',
        '-x264-params',
        'b-adapt=0:scenecut=0',
        input
      ],
      { timeout: 5000 }
    );
    const reference = colours(input);
    if (reference.length !== action.frames || reference.at(-1) !== 'blue' || reference.at(-2) !== 'red')
      throw new Error('Bad reference clip');
    const digest = createHash('sha256').update(readFileSync(input)).digest();
    const assets = { version: 'v', entries: [{ name: 'clip.mp4', hash: 'sha256-' + digest.toString('base64') }] };
    mkdirSync(join(dir, 'assets'));
    renameSync(input, join(dir, 'assets', digest.toString('hex') + '.mp4'));
    const child = spawn(binary, ['-', '--control', '--no-web', '--quiet', '--dir', dir], {
      stdio: ['pipe', 'pipe', 'inherit'],
      timeout: 8000,
      killSignal: 'SIGKILL'
    });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = (event: object) => child.stdin.write(JSON.stringify(event) + '\n');
    try {
      const size = { width: 320, height: 180 };
      const canvas = { ...size, frameRate: 30 };
      const frame = { x: 0, y: 0, ...size };
      const placement = {
        destination: frame,
        fit: 'stretch',
        sourceCrop: { top: 0, left: 0, bottom: 0, right: 0 },
        alignment: { horizontal: 'center', vertical: 'center' }
      };
      const items = [{ id: 'item', sourceId: 'clip', frame, placement, visible: true, opacity: 1, rotation: 0 }];
      const audio = {
        balance: 0,
        filters: [],
        monitor: 'off',
        mono: false,
        muted: false,
        syncOffsetMs: 0,
        tracks: [1],
        volumeDb: 0
      };
      const sources = [
        {
          id: 'clip',
          kind: 'video',
          props: { src: 'clip.mp4', loop: mode === 'loop' },
          size,
          audio: sound ? audio : undefined
        }
      ];
      const snapshot = {
        id: 'show',
        revision: 1,
        canvas,
        sources,
        activeScene: 'main',
        scenes: [{ id: 'main', items, audio: sound ? ['clip'] : [] }]
      };
      send({
        type: 'configure',
        statsSeconds: 0.1,
        encoding: canvas,
        outputs: [{ id: 'out', kind: 'record', directory: dir }]
      });
      send({ type: 'stream', message: { kind: 'setup', id: 'show', canvas, assets, serve: {} } });
      send({ type: 'stream', message: { kind: 'update', snapshot } });
      let elapsed = 0;
      const duration = action.frames / 12;
      const until = mode === 'loop' ? duration * 4 + 0.25 : mode === 'restart' ? duration * 2 + 1 : duration + 0.6;
      let restarted = false;
      while (elapsed < until) {
        const { value, done } = await lines.next();
        if (done) throw new Error('Missing clip reports');
        const event = JSON.parse(value);
        if (event.type === 'error' || event.status?.error || Object.keys(event.status?.sourceErrors ?? {}).length)
          throw new Error(value);
        if (event.stats?.encodedFps > 0) elapsed += event.stats.seconds;
        if (mode === 'restart' && !restarted && elapsed >= duration + 0.35) {
          send({ type: 'stream', message: { kind: 'event', event: { kind: 'media:restart', sourceId: 'clip' } } });
          restarted = true;
        }
      }
      send({ type: 'configure', encoding: canvas, outputs: [] });
    } finally {
      child.stdin.end();
      if ((await closed)[0] !== 0) throw new Error('Clip runtime did not exit cleanly');
    }
    const [file] = readdirSync(dir).filter(f => f.endsWith('.mp4'));
    if (!file) throw new Error('Missing recording');
    return boundaries(join(dir, file), action.frames, bug);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const runtime = host<{ root: string; bug?: string }, Action, { picture: string; audio: string }>({
  open: ctx => ({ root: ctx.dataDir, bug: ctx.bug }),
  act: ({ root, bug }, a) => play(root, a, bug)
});
export default test<Action, undefined, { runtime: typeof runtime }>({
  id: 'clip',
  bug: 'hold-first',
  hosts: { runtime },
  maxSteps: 1,
  choices: () =>
    [5, 8].flatMap(frames => [choice<Action>({ op: 'ordered', frames }), choice<Action>({ op: 'reordered', frames })]),
  act(w, a) {
    w.hosts.runtime.send(a);
  },
  reply(_w, _a, result) {
    expect(result, 'hold-last-picture').toEqual({ picture: 'blue', audio: 'ok' });
  }
});
