import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';
import { control } from './plugin';

const binary =
  process.env.AGENT_VIGNETTE_NATIVE ??
  fileURLToPath(new URL('../../target/native-lab/vignette-native.app/Contents/MacOS/vignette-native', import.meta.url));
const canvas = { width: 3840, height: 2160, frameRate: 60 };
type Setup = { op: 'single' | 'stack'; count: number };
type Control = { op: 'cut' | 'keep' | 'finish' };
type Action = Setup | Control;
type PageStats = { fps: number };

function start(root: string, bug?: string) {
  const dir = mkdtempSync(join(root, 'paint-'));
  const file = join(dir, 'live.html');
  writeFileSync(
    file,
    `<!doctype html><body><script>
  let i = 0;
  function animate() {
    document.body.style.background = (++i % 2) ? 'red' : 'blue';
    requestAnimationFrame(animate);
  }
  animate();
  </script>`
  );
  const child = spawn(binary, ['-', '--control', '--quiet', '--dir', dir], {
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 20000,
    killSignal: 'SIGKILL'
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const finished = new Promise<boolean>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => resolve(code === 0));
  });
  const send = control(child.stdin);
  // Two full reports establish that every page was actively painting before the cut or shutdown.
  async function painted(count: number) {
    for (;;) {
      const { done, value } = await lines.next();
      if (done) throw new Error('No live stack before exit');
      const event = JSON.parse(value);
      if (event.type === 'error' || event.status?.error) throw new Error(value);
      if (event.type !== 'stats') continue;
      // The first stats can cover only the pages that have finished loading so far.
      const pages = Object.values<PageStats>(event.stats.sources ?? {});
      if (pages.length === count && pages.every(page => page.fps > 0)) return;
    }
  }
  async function close(omitEOF = false) {
    if (!omitEOF && !child.stdin.writableEnded) child.stdin.end();
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      return await finished;
    } finally {
      clearTimeout(watchdog);
    }
  }
  return {
    // Keep and cut exercise both the original stack and a partially retired stack at EOF.
    async apply(action: Action) {
      if (action.op === 'finish') return close(bug === 'omit-eof');
      if (action.op === 'cut') send({ type: 'layers', layers: ['0'] });
      if (!('count' in action)) return null;
      const layers = Array.from({ length: action.count }, (_, i) => String(i));
      send({ type: 'configure', statsSeconds: 0.25, encoding: canvas, outputs: [] });
      send({ type: 'layers', layers });
      for (const layer of layers) {
        send({
          type: 'stream',
          layer,
          message: { kind: 'setup', id: layer, canvas, assets: { version: 'v', entries: [] }, serve: {} }
        });
        const frame = { x: 0, y: 0, width: canvas.width, height: canvas.height };
        const placement = {
          destination: frame,
          fit: 'stretch',
          sourceCrop: { top: 0, left: 0, bottom: 0, right: 0 },
          alignment: { horizontal: 'center', vertical: 'center' }
        };
        const items = [{ id: 'label', sourceId: 'page', frame, placement, visible: true, opacity: 1, rotation: 0 }];
        const sources = [
          {
            id: 'page',
            kind: 'browser',
            size: { width: canvas.width, height: canvas.height },
            props: { url: pathToFileURL(file).href }
          }
        ];
        const snapshot = {
          id: layer,
          revision: 1,
          canvas,
          sources,
          activeScene: 'main',
          scenes: [{ id: 'main', items, audio: [] }]
        };
        send({ type: 'stream', layer, message: { kind: 'update', snapshot } });
      }
      await painted(action.count);
      await painted(action.count);
      return null;
    },
    async dispose() {
      try {
        await close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };
}

// There is one stdin reader. The layer kernels and CEF callbacks run concurrently with it.
const runtime = host<ReturnType<typeof start>, Action>({
  open: ctx => start(ctx.dataDir, ctx.bug),
  act: (app, action) => app.apply(action),
  close: app => app.dispose()
});
type Hosts = { runtime: typeof runtime };
export default test<Action, undefined, Hosts>({
  id: 'paint-exit',
  bug: 'omit-eof',
  hosts: { runtime },
  maxSteps: 3,
  choices: w => {
    if (w.step === 1)
      return [
        choice<Action>({ op: 'single', count: 1 }),
        ...[8, 10].map(count => choice<Action>({ op: 'stack', count }))
      ];
    if (w.step === 2) return [choice<Action>({ op: 'keep' }), choice<Action>({ op: 'cut' })];
    return [choice<Action>({ op: 'finish' })];
  },
  act(w, a) {
    w.hosts.runtime.send(a);
  },
  reply(_w, { action }, reply) {
    if (action.op === 'finish') expect(reply, 'graceful-paint-exit').toEqual(true);
  }
});
