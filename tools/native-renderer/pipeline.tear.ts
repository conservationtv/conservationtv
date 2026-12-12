import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';
import { control } from './plugin';

const binary =
  process.env.AGENT_VIGNETTE_NATIVE ??
  fileURLToPath(new URL('../../target/native-lab/vignette-native.app/Contents/MacOS/vignette-native', import.meta.url));
type Setup = { op: 'single' | 'stack'; count: number };
type Resize = { op: 'resize'; width: number };
type Action = Setup | Resize;
const initial = 320;

function start(dir: string, bug?: string) {
  const child = spawn(binary, ['-', '--control', '--no-web', '--quiet', '--dir', dir], {
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 10000,
    killSignal: 'SIGKILL'
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const finished = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error('runtime exit ' + code))));
  });
  const send = control(child.stdin);
  function configure(width: number) {
    send({ type: 'configure', statsSeconds: 0.075, encoding: { width, height: 180, frameRate: 30 }, outputs: [] });
  }
  async function nextWidth(): Promise<number> {
    for (;;) {
      const { done, value } = await lines.next();
      if (done) throw new Error('runtime ended before the next report');
      const event = JSON.parse(value);
      if (event.type === 'stats') return event.stats.frame.width;
    }
  }
  return {
    async apply(action: Action) {
      if (action.op !== 'resize') {
        const layers = Array.from({ length: action.count }, (_, i) => 'layer-' + i);
        const canvas = { width: initial, height: 180, frameRate: 30 };
        configure(initial);
        send({ type: 'layers', layers });
        // The one control reader fans out to independent kernels. Start them in a single burst.
        for (const layer of layers)
          send({
            type: 'stream',
            layer,
            message: { kind: 'setup', id: layer, canvas, assets: { version: 'v', entries: [] }, serve: {} }
          });
        return nextWidth();
      }
      configure(action.width);
      // An in-flight report is fine until the new pipeline itself has reported.
      while ((await nextWidth()) !== action.width) {}
      if (bug === 'restore-old-size') configure(initial);
      for (let i = 0; i < 4; i++) {
        const width = await nextWidth();
        if (width !== action.width) return width;
      }
      return action.width;
    },
    async close() {
      child.stdin.end();
      await finished;
    }
  };
}

const runtime = host<ReturnType<typeof start>, Action, number>({
  open: ctx => start(ctx.dataDir, ctx.bug),
  act: (app, action) => app.apply(action),
  close: app => app.close()
});

type Hosts = { runtime: typeof runtime };
export default test<Action, undefined, Hosts>({
  id: 'one-pipeline',
  bug: 'restore-old-size',
  hosts: { runtime },
  maxSteps: 3,
  choices: w =>
    w.step === 1
      ? [choice<Action>({ op: 'single', count: 1 }), ...[2, 4, 8].map(count => choice<Action>({ op: 'stack', count }))]
      : [240, 480].map(width => choice<Action>({ op: 'resize', width })),
  act(w, a) {
    w.hosts.runtime.send(a);
  },
  reply(_w, { action }, reply) {
    expect(reply, 'current-output-width').toEqual(action.op === 'resize' ? action.width : initial);
  }
});
