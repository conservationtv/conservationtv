import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';
import { control } from './plugin';

const binary =
  process.env.AGENT_VIGNETTE_NATIVE ??
  fileURLToPath(new URL('../../target/native-lab/vignette-native.app/Contents/MacOS/vignette-native', import.meta.url));
const layers = ['left', 'right'];
const canvas = { width: 320, height: 180, frameRate: 30 };
type Action = { op: 'hide' | 'swap' | 'restore' | 'probe'; shutdown: boolean };

function colours(dir: string) {
  const files = readdirSync(dir).filter(name => name.endsWith('.mp4'));
  if (files.length !== 1) throw new Error('Expected one recording, found ' + files.join(','));
  const pixels = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    join(dir, files[0]!),
    '-an',
    '-vf',
    'scale=32:16:flags=area',
    '-pix_fmt',
    'rgb24',
    '-fps_mode',
    'passthrough',
    '-f',
    'rawvideo',
    '-'
  ]);
  const frame = 32 * 16 * 3;
  if (pixels.length < 3 * frame || pixels.length % frame) throw new Error('Incomplete recording');
  return [8, 24].map(x => {
    const samples = [1, 2, 3].map(back => {
      // Check both channels to distinguish saturated red or blue from a blended frame during navigation.
      const i = pixels.length - back * frame + (8 * 32 + x) * 3;
      if (pixels[i]! > 190 && pixels[i + 2]! < 60) return 'red';
      if (pixels[i + 2]! > 190 && pixels[i]! < 60) return 'blue';
      return 'other';
    });
    return new Set(samples).size === 1 ? samples[0] : 'changing';
  });
}

function start(root: string, bug?: string) {
  // Tear can reuse the host directory across trials. Keep each CEF cache and recording local.
  const dir = mkdtempSync(join(root, 'pages-'));
  const urls = ['red', 'blue'].map(colour => {
    const file = join(dir, colour + '.html');
    writeFileSync(file, '<!doctype html><style>html { background:' + colour + ' }</style>');
    return pathToFileURL(file).href;
  });
  const child = spawn(binary, ['-', '--control', '--quiet', '--dir', dir], {
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 15000,
    killSignal: 'SIGKILL'
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const finished = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error('runtime exit ' + code))));
  });
  const send = control(child.stdin);
  // Fail on either a layer or a source error even while waiting for an unrelated report.
  async function next() {
    const { done, value } = await lines.next();
    if (done) throw new Error('Renderer exited while waiting for reports');
    const event = JSON.parse(value);
    if (event.status?.error || Object.keys(event.status?.sourceErrors ?? {}).length)
      throw new Error(JSON.stringify(event.status));
    return event;
  }
  async function close() {
    if (!child.stdin.writableEnded) child.stdin.end();
    await finished;
  }
  send({
    type: 'configure',
    statsSeconds: 0.1,
    encoding: canvas,
    outputs: [{ id: 'probe', kind: 'record', directory: dir }]
  });
  send({ type: 'layers', layers });
  for (const layer of layers)
    send({
      type: 'stream',
      layer,
      message: { kind: 'setup', id: 'overlay', canvas, assets: { version: 'v', entries: [] }, serve: {} }
    });
  let revision = 0;
  // Both layers must settle the same revision. They can finish in either order after a hide or navigation.
  async function updateLayers(action: Action) {
    revision++;
    const waiting = new Set(layers);
    for (const [i, layer] of layers.entries()) {
      const url = urls[bug === 'same-url' ? 0 : action.op === 'swap' ? 1 - i : i];
      const size = { width: action.op === 'restore' ? 320 : 160, height: 180 };
      const props = { url, shutdownWhenHidden: action.shutdown };
      const sources = [{ id: 'page', kind: 'browser', props, size }];
      const frame = { x: i * 160, y: 0, width: 160, height: 180 };
      const placement = {
        destination: frame,
        fit: 'stretch',
        sourceCrop: { top: 0, left: 0, bottom: 0, right: 0 },
        alignment: { horizontal: 'center', vertical: 'center' }
      };
      const items = [
        { id: 'picture', sourceId: 'page', frame, placement, visible: action.op !== 'hide', opacity: 1, rotation: 0 }
      ];
      const snapshot = {
        id: 'overlay',
        revision,
        canvas,
        sources,
        activeScene: 'main',
        scenes: [{ id: 'main', items, audio: [] }]
      };
      send({ type: 'stream', layer, message: { kind: 'update', snapshot } });
    }
    while (waiting.size) {
      const event = await next();
      if (event.status?.revision.settled === revision) waiting.delete(event.layer);
    }
  }

  return {
    async dispose() {
      try {
        await close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    // Record only the final probe. Close the output before reading its MP4 so the encoder can drain.
    async apply(action: Action) {
      await updateLayers(action);
      if (action.op !== 'probe') return null;
      // A settled snapshot can precede a navigation's first paint. Observe five encoding intervals.
      for (let reports = 0; reports < 5;) if ((await next()).stats?.encodedFps > 0) reports++;
      send({ type: 'configure', encoding: canvas, outputs: [] });
      for (;;) {
        const event = await next();
        if (event.type === 'outputs' && !event.outputs.probe) break;
      }
      await close();
      return colours(dir);
    }
  };
}

const renderer = host<ReturnType<typeof start>, Action>({
  open: ctx => start(ctx.dataDir, ctx.bug),
  act: (app, action) => app.apply(action),
  close: app => app.dispose()
});

// The two kernels run concurrently under one serial control stream. No model of page state.
type Hosts = { renderer: typeof renderer };
export default test<Action, undefined, Hosts>({
  id: 'browser-layers',
  bug: 'same-url',
  hosts: { renderer },
  maxSteps: 8,
  choices: w => {
    const ops: Action['op'][] = w.step === 8 ? ['probe'] : ['swap', 'restore', 'hide'];
    return ops.flatMap(op => [true, false].map(shutdown => choice<Action>({ op, shutdown })));
  },
  act(w, action) {
    w.hosts.renderer.send(action);
  },
  reply(_w, { action }, result) {
    if (action.op === 'probe') expect(result, 'separate-browser-pictures').toEqual(['red', 'blue']);
  }
});
