import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';

const binary =
  process.env.AGENT_VIGNETTE_NATIVE ??
  fileURLToPath(new URL('../../target/native-lab/vignette-native.app/Contents/MacOS/vignette-native', import.meta.url));
const finalLayers = ['a', 'b'];
type Stack = { op: 'stack'; layers: string[] };
type Finish = { op: 'finish' };
type Action = Stack | Finish;

function start(dir: string, bug?: string) {
  const child = spawn(binary, ['-', '--control', '--no-web', '--quiet', '--dir', dir], {
    stdio: ['pipe', 'pipe', 'inherit']
  });
  const finished = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error('runtime exit ' + code))));
  });
  child.stdout.setEncoding('utf8');
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
  });
  return {
    stack(layers: string[]) {
      child.stdin.write(
        JSON.stringify({ type: 'layers', layers: bug === 'omit-last' ? layers.slice(0, -1) : layers }) + '\n'
      );
    },
    // Drain stdout through EOF so each last status reflects disposal, even if the layer was removed and reused.
    async finish() {
      if (!child.stdin.writableEnded) child.stdin.end();
      await finished;
      const phases: Record<string, string> = {};
      for (const line of output.trim().split('\n')) {
        const event = JSON.parse(line);
        if (event.type === 'status' && finalLayers.includes(event.layer)) phases[event.layer] = event.status.phase;
      }
      return phases;
    }
  };
}

// One control reader applies lines serially. The reporter runs concurrently until EOF.
const runtime = host<ReturnType<typeof start>, Action>({
  open: ctx => start(ctx.dataDir, ctx.bug),
  act: (app, action) => (action.op === 'stack' ? app.stack(action.layers) : app.finish()),
  close: async app => {
    await app.finish();
  }
});
type Hosts = { runtime: typeof runtime };
export default test<Action, undefined, Hosts>({
  id: 'layer-exit',
  bug: 'omit-last',
  hosts: { runtime },
  maxSteps: 10,
  choices: w =>
    w.step === 10
      ? [choice<Action>({ op: 'finish' })]
      : w.step === 9
        ? [choice<Action>({ op: 'stack', layers: finalLayers })]
        : [['a'], ['a', 'b'], ['b'], []].map(layers => choice<Action>({ op: 'stack', layers })),
  act(w, a) {
    w.hosts.runtime.send(a);
  },
  reply(_w, { action }, reply) {
    if (action.op !== 'finish') return;
    if (!(reply instanceof Object)) throw new Error('Missing final layer reports');
    const phases = new Map(Object.entries(reply));
    for (const layer of finalLayers) {
      expect(phases.get(layer), 'final-layer-disposed').toEqual('disposed');
    }
  }
});
