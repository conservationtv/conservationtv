import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';
import { control } from './plugin';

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

// A loop can end mid-frame. Check only completed blue runs against the 12 FPS clip on the 30 FPS programme clock.
function validLoops(sequence: string, duration: number) {
  const complete = [...sequence.matchAll(/B+/g)].filter(b => b.index + b[0].length < sequence.length);
  const cycle = duration * 30;
  return (
    complete.length >= 3 &&
    complete.every(
      (b, i) => b[0].length >= 2 && b[0].length <= 3 && Math.abs(b.index - complete[0]!.index - cycle * i) <= 1
    )
  );
}

// A restart must visibly return to red. A held clip must end on several blue programme frames.
function validPicture(sequence: string, duration: number) {
  if (mode === 'loop') return validLoops(sequence, duration);
  if (mode === 'restart') return /B{4,}R{5,}B{4,}$/.test(sequence);
  return /R+B{3,}$/.test(sequence);
}

// Allow up to 80 ms at the edges of a burst. Only an explicit restart should split the tone in two.
function validSound(recording: string, duration: number, sequence: string) {
  const audio = sound ? tone(recording) : '';
  const bursts = audio.split(/0{3,}/);
  if (process.env.CLIP_TRACE)
    console.error({ sequence, bursts: bursts.map(b => b.length), gaps: audio.match(/0+/g)?.map(s => s.length) });
  if (!sound) return true;
  const minimum = (mode === 'loop' ? 3 : 1) * duration * 100 - 8;
  return bursts.length === (mode === 'restart' ? 2 : 1) && bursts.every(b => b.length >= minimum);
}

function boundaries(recording: string, frames: number, bug?: string) {
  const coloursSeen = colours(recording);
  if (bug === 'hold-first') coloursSeen.fill(coloursSeen.find(c => c !== 'other') ?? 'other');
  const sequence = coloursSeen.map(c => (c === 'blue' ? 'B' : c === 'red' ? 'R' : '-')).join('');
  const duration = frames / 12;
  // Recording length can differ by a frame across identical replays. Return only the two observed outcomes.
  return {
    picture: validPicture(sequence, duration) ? 'blue' : sequence.includes('B') ? 'wrong-timing' : 'missing-blue',
    audio: validSound(recording, duration, sequence) ? 'ok' : 'wrong-tone'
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

// Verify the source clip independently before giving its content-addressed asset to the renderer.
function prepareClip(dir: string, action: Action) {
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
  return assets;
}

// Use encoded time so a slow startup does not eat into the requested playback interval.
async function watchPlayback(lines: AsyncIterator<string>, send: ReturnType<typeof control>, duration: number) {
  let elapsed = 0;
  const until = mode === 'loop' ? duration * 4 + 0.25 : mode === 'restart' ? duration * 2 + 1 : duration + 0.6;
  let restarted = false;
  while (elapsed < until) {
    // Restart once, after the held frame is visible. Measure through the end of the second pass.
    const seconds = await encodedSeconds(lines);
    elapsed += seconds;
    if (mode === 'restart' && !restarted && elapsed >= duration + 0.35) {
      send({ type: 'stream', message: { kind: 'event', event: { kind: 'media:restart', sourceId: 'clip' } } });
      restarted = true;
    }
  }
}

// A source error can be reported independently of an output error. Neither is a valid silent interval.
async function encodedSeconds(lines: AsyncIterator<string>): Promise<number> {
  const { value, done } = await lines.next();
  if (done) throw new Error('Missing clip reports');
  const event = JSON.parse(value);
  if (event.type === 'error' || event.status?.error || Object.keys(event.status?.sourceErrors ?? {}).length)
    throw new Error(value);
  return event.stats?.encodedFps > 0 ? event.stats.seconds : 0;
}

async function record(dir: string, action: Action) {
  const assets = prepareClip(dir, action);
  const child = spawn(binary, ['-', '--control', '--no-web', '--quiet', '--dir', dir], {
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 8000,
    killSignal: 'SIGKILL'
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = control(child.stdin);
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
    await watchPlayback(lines, send, action.frames / 12);
    send({ type: 'configure', encoding: canvas, outputs: [] });
  } finally {
    child.stdin.end();
    await closed;
  }
  if (child.exitCode !== 0) throw new Error('Clip runtime did not exit cleanly');
}

async function play(root: string, action: Action, bug?: string) {
  const dir = mkdtempSync(join(root, 'clip-'));
  try {
    await record(dir, action);
    const [file] = readdirSync(dir).filter(f => f.endsWith('.mp4'));
    if (!file) throw new Error('Missing recording');
    return boundaries(join(dir, file), action.frames, bug);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type ClipHost = { root: string; bug?: string };
type Observation = ReturnType<typeof boundaries>;
const runtime = host<ClipHost, Action, Observation>({
  open: ctx => ({ root: ctx.dataDir, bug: ctx.bug }),
  act: ({ root, bug }, a) => play(root, a, bug)
});
type Hosts = { runtime: typeof runtime };
export default test<Action, undefined, Hosts>({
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
