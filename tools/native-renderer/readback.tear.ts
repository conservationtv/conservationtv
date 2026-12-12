import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';
import { control } from './plugin';

const binary =
  process.env.AGENT_VIGNETTE_NATIVE ??
  fileURLToPath(new URL('../../target/native-lab/vignette-native.app/Contents/MacOS/vignette-native', import.meta.url));
const sizes = { small: [640, 360], padded: [962, 542], hd: [1920, 1080], uhd: [3840, 2160] } as const;
type Format = keyof typeof sizes;
type Action = { op: Format | 'finish' };
type Packet = { pts: number; flags: string };
type Clip = { format: Format; directory: string };

// Inspect a closed MP4. Stats alone cannot tell if a late frame used the previous
// generation's stride, or if the encoder failed to drain on EOF.
function inspect(directory: string, format: Format) {
  const files = readdirSync(directory).filter(f => f.endsWith('.mp4'));
  if (files.length !== 1) return format + ' files ' + files.length;
  const file = join(directory, files[0]!);
  const probe = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height:packet=pts,flags',
        '-of',
        'json',
        file
      ],
      { encoding: 'utf8', timeout: 5000 }
    )
  );
  const { width, height } = probe.streams[0] ?? {};
  const packets: Packet[] = probe.packets ?? [];
  if (width !== sizes[format][0] || height !== sizes[format][1]) return format + ' got ' + width + 'x' + height;
  if (
    packets.length < 3 ||
    !packets[0]?.flags.includes('K') ||
    packets.some((p, i) => i > 0 && !(p.pts > packets[i - 1]!.pts))
  )
    return format + ' bad timestamps or keyframe';
  return inspectPixels(file, format, packets.length);
}

// Compare the decoded frame count to the packet count, then sample the red and blue halves away from the edges.
function inspectPixels(file: string, format: Format, count: number) {
  const rgb = execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-i',
      file,
      '-an',
      '-vf',
      'scale=16:8',
      '-fps_mode',
      'passthrough',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      '-'
    ],
    { timeout: 8000 }
  );
  const bytes = 16 * 8 * 3;
  if (rgb.length !== bytes * count) return format + ' incomplete decode';
  // Setup and EOF may precede the source upload or follow its disposal.
  for (let i = Math.floor(count / 3); i < Math.ceil((count * 2) / 3); i++) {
    // Each half needs a strong primary and very little of the opposite colour to catch a stale stride.
    const row = i * bytes + 4 * 16 * 3;
    if (
      rgb[row + 3 * 3]! < 210 ||
      rgb[row + 3 * 3 + 2]! > 40 ||
      rgb[row + 12 * 3 + 2]! < 210 ||
      rgb[row + 12 * 3]! > 40
    )
      return format + ' wrong colours';
  }
  return null;
}

// Each report can describe a different output. Keep failures distinct from a report with no new encoded frames.
function progress(line: string, id: string) {
  const event = JSON.parse(line);
  const output = event.outputs?.[id];
  if (event.type === 'error' || event.status?.error || output?.error) return null;
  return { opened: output?.phase === 'open', encoded: event.stats?.encodedFps > 0 };
}

function start(root: string, bug?: string) {
  const dir = mkdtempSync(join(root, 'readback-'));
  const child = spawn(binary, ['-', '--control', '--no-web', '--quiet', '--dir', dir], {
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 15000,
    killSignal: 'SIGKILL'
  });
  const done = once(child, 'close');
  const reports = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = control(child.stdin);
  const canvas = { width: 640, height: 360, frameRate: 60 };
  const sources = ['#ff0000', '#0000ff'].map((color, i) => ({
    id: 's' + i,
    kind: 'color',
    props: { color },
    size: { width: 320, height: 360 }
  }));
  const items = sources.map(({ id }, i) => {
    const frame = { x: i * 320, y: 0, width: 320, height: 360 };
    const placement = {
      destination: frame,
      fit: 'stretch',
      sourceCrop: { top: 0, left: 0, bottom: 0, right: 0 },
      alignment: { horizontal: 'center', vertical: 'center' }
    };
    return { id, sourceId: id, frame, placement, visible: true, opacity: 1, rotation: 0 };
  });
  const clips: Clip[] = [];
  async function stop() {
    if (!child.stdin.writableEnded) child.stdin.end();
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      return (await done)[0] === 0;
    } finally {
      clearTimeout(watchdog);
    }
  }
  // Nothing should be inspected while the last encoder may still be draining the output queue.
  async function finish() {
    if (!(await stop())) return 'shutdown failed';
    for (const clip of clips) {
      const error = inspect(clip.directory, clip.format);
      if (error) return error;
    }
    return null;
  }

  // Wait for two encoding reports after the new file opens. Earlier reports can belong to the previous encoder.
  async function waitForOutput(id: string) {
    let open = false;
    let intervals = 0;
    while (intervals < 2) {
      // Only the target output can satisfy this wait. Preserve errors from either the pipeline or that output.
      const { done, value } = await reports.next();
      if (done) return 'ended before ' + id;
      const report = progress(value, id);
      if (!report) return value;
      if (report.opened) open = true;
      if (open && report.encoded) intervals++;
    }
    return null;
  }

  return {
    async apply({ op }: Action) {
      if (op === 'finish') return finish();
      const [width, height] = sizes[op];
      const id = 'take-' + clips.length;
      const directory = mkdtempSync(join(dir, id + '-'));
      const encoding = { width: bug === 'wrong-size' ? width + 16 : width, height, frameRate: 60 };
      send({ type: 'configure', encoding, statsSeconds: 0.12, outputs: [{ id, kind: 'record', directory }] });
      if (!clips.length) {
        send({
          type: 'stream',
          message: { kind: 'setup', id: 'bars', canvas, assets: { version: 'v', entries: [] }, serve: {} }
        });
        const snapshot = {
          id: 'bars',
          revision: 1,
          canvas,
          sources,
          activeScene: 'main',
          scenes: [{ id: 'main', items, audio: [] }]
        };
        send({ type: 'stream', message: { kind: 'update', snapshot } });
      }
      clips.push({ format: op, directory });
      // Reconfigure while recording. Do not stop the previous output first.
      return waitForOutput(id);
    },
    async close() {
      try {
        await stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };
}

const runtime = host<ReturnType<typeof start>, Action, string | null>({
  open: ctx => start(ctx.dataDir, ctx.bug),
  act: (app, a) => app.apply(a),
  close: app => app.close()
});

type Hosts = { runtime: typeof runtime };
export default test<Action, undefined, Hosts>({
  id: 'readback',
  bug: 'wrong-size',
  hosts: { runtime },
  maxSteps: 4,
  choices(w) {
    const steps: Action['op'][][] = [['padded', 'uhd'], ['small', 'hd'], ['padded', 'uhd'], ['finish']];
    return steps[w.step - 1]!.map(op => choice<Action>({ op }));
  },
  act(w, a) {
    w.hosts.runtime.send(a);
  },
  reply(_w, _a, result) {
    expect(result, 'complete-recordings').toEqual(null);
  }
});
