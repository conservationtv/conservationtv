import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';

type Action = { op: 'early' | 'live' | 'observe' };
const binary =
  process.env.PROGRAM ?? fileURLToPath(new URL('../../target/debug/examples/native_program', import.meta.url));
const encoding = { width: 640, height: 360, fps: 30, bitrateKbps: 1500, keyframeSeconds: 1 };

async function open(root: string, bug?: string) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  if (!(address instanceof Object) || !process.env.MOQ) throw new Error('Expected MOQ and a free TCP port');
  const port = address.port;
  const dir = mkdtempSync(join(root, 'preview-'));
  const page = join(dir, 'green.html');
  writeFileSync(page, '<!doctype html><style>html {background:lime}</style>');
  const data: Buffer[] = [];
  let log = '';
  const rx = spawn(
    process.env.MOQ,
    ['--listen-tcp-bind', '127.0.0.1:' + port, '--auth-public', 'lab', '--broadcast', 'lab', 'export', 'fmp4'],
    {
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MOQ_'))),
      timeout: 27000
    }
  );
  const exited = once(rx, 'close');
  rx.stdout.on('data', chunk => data.push(chunk));
  rx.stderr.on('data', chunk => {
    log += chunk;
  });
  const app = spawn(binary, [join(dir, 'agent'), JSON.stringify(encoding), page], {
    env: { ...process.env, AGENT_NATIVE_VIDEO_CODEC: 'h264' },
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 28000
  });
  const closed = once(app, 'close');
  const replies = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  // The initial ready message, periodic stats and command acknowledgements use different fields.
  async function command(op?: string) {
    if (op) app.stdin.write(op + '\n');
    const { value, done } = await replies.next();
    if (done) throw new Error('Harness exited at ' + op);
    const reply = JSON.parse(value);
    if (!(op ? (op === 'stats' ? reply.stats : reply.done === op) : reply.ready)) throw new Error(value);
  }
  async function waitForStandby() {
    const until = Date.now() + 4000;
    while (!data.length && Date.now() < until) await new Promise(r => setTimeout(r, 25));
    if (!data.length) throw new Error('No standby segment: ' + log.slice(-300));
  }

  // The early path must see the standby stream before startup. The live path waits for a programme report first.
  async function joinPreview(op: 'early' | 'live') {
    await command();
    if (op === 'live') {
      await command('start');
      await command('stats');
    }
    if (rx.exitCode !== null) throw new Error(log);
    await command('preview ' + port);
    if (op === 'early') {
      await waitForStandby();
      await command('start');
    }
    return 'joined';
  }

  return {
    async run({ op }: Action) {
      if (op !== 'observe') return joinPreview(op);
      await command('stats');
      if (rx.exitCode !== null || rx.signalCode !== null)
        return log.includes('changed its codec configuration') ? 'configuration-changed' : 'ended-early';
      // The init segment can be valid even if the live video never arrived.
      const frames = spawnSync(
        'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-i',
          'pipe:0',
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
        { input: Buffer.concat(data), timeout: 2000 }
      ).stdout;
      const tail = frames.subarray(-30 * 3);
      const green = tail.length === 90 && tail.every((v, i) => (i % 3 === 1 ? v > 190 : v < 45));
      return bug === 'init-only' || !green ? 'no-live-picture' : 'green';
    },
    async close() {
      try {
        app.stdin.end('unpreview\n');
        if ((await closed)[0] !== 0) throw new Error('Programme failed to exit');
      } finally {
        rx.kill('SIGINT');
        await exited;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };
}

const receiver = host<Awaited<ReturnType<typeof open>>, Action, string>({
  open: ctx => open(ctx.dataDir, ctx.bug),
  act: (app, a) => app.run(a),
  close: app => app.close()
});

type Hosts = { receiver: typeof receiver };
export default test<Action, undefined, Hosts>({
  id: 'preview-join',
  bug: 'init-only',
  maxSteps: 2,
  hosts: { receiver },
  choices: w => (w.step === 1 ? [choice({ op: 'early' }), choice({ op: 'live' })] : [choice({ op: 'observe' })]),
  act(w, a) {
    w.hosts.receiver.send(a);
  },
  reply(_w, { action }, result) {
    expect(result, 'live-preview').toEqual(action.op === 'observe' ? 'green' : 'joined');
  }
});
