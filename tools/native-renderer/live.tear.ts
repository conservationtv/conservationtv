import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';
import { control } from './plugin';

const binary =
  process.env.AGENT_VIGNETTE_NATIVE ??
  fileURLToPath(new URL('../../target/native-lab/vignette-native.app/Contents/MacOS/vignette-native', import.meta.url));
const plugin =
  process.env.AGENT ?? fileURLToPath(new URL('../../target/debug/examples/native_source', import.meta.url));
type Publish = { op: 'paced' | 'burst'; rate: number };
type Observe = { op: 'observe' };
type Action = Publish | Observe;

async function open(dir: string, bug?: string) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!(address instanceof Object)) throw new Error('Expected a TCP socket');
  const env = { ...process.env, CTV_AGENT_NATIVE_INPUTS: 'tcp://127.0.0.1:' + address.port + '?id={streamId}' };
  const child = spawn(binary, ['-', '--control', '--no-web', '--quiet', '--dir', dir, '--source', plugin], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 16000,
    killSignal: 'SIGKILL'
  });
  const stopped = once(child, 'close');
  const reports = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = control(child.stdin);
  const canvas = { width: 320, height: 180, frameRate: 30 };
  let incoming = false;
  const senders: Promise<unknown>[] = [];
  // Count the renderer's reporting intervals only after the publisher has actually produced bytes.
  async function observe() {
    let elapsed = 0;
    while (elapsed < 4) {
      const stats = await nextStats();
      if (!incoming) continue;
      if (stats.sources.camera?.fps > 0) return true;
      elapsed += stats.seconds;
    }
    return false;
  }
  // Do not let a source error turn into a four-second timeout.
  async function nextStats() {
    for (;;) {
      const { value, done } = await reports.next();
      if (done) throw new Error('Renderer quit before reporting live frames');
      const event = JSON.parse(value);
      // Status messages can report an error on the whole scene or just the camera.
      if (event.type === 'error' || event.status?.error || Object.keys(event.status?.sourceErrors ?? {}).length)
        throw new Error(value);
      if (event.stats) return event.stats;
    }
  }
  return {
    async act(a: Action) {
      if (a.op === 'observe') return observe();
      // The connection remains open. EOF would mask a player that only drains its queue at the end.
      server.on('connection', socket => {
        socket.on('error', () => {});
        const encoder = spawn(
          'ffmpeg',
          [
            '-nostdin',
            '-v',
            'error',
            '-readrate',
            a.op === 'burst' ? '4' : '1',
            '-f',
            'lavfi',
            '-i',
            'testsrc2=size=320x180:rate=' + a.rate,
            '-vcodec',
            'libx264',
            '-threads',
            '1',
            '-g',
            String(a.rate / 2),
            '-preset',
            'ultrafast',
            '-tune',
            'zerolatency',
            '-f',
            'mpegts',
            '-muxdelay',
            '0',
            '-'
          ],
          { stdio: ['ignore', 'pipe', 'ignore'], timeout: 16000 }
        );
        senders.push(once(encoder, 'close'));
        socket.on('close', () => encoder.kill());
        encoder.stdout.once('data', () => {
          incoming = true;
        });
        if (bug === 'no-bytes') encoder.stdout.resume();
        else encoder.stdout.pipe(socket);
      });
      const frame = { x: 0, y: 0, width: 320, height: 180 },
        size = { width: 320, height: 180 };
      const id = '00000000-0000-0000-0000-000000000000';
      const sources = [
        { id: 'camera', kind: 'ctv-stream', size, props: { organisationId: id, streamId: id, size, video: true } }
      ];
      const placement = {
        destination: frame,
        fit: 'stretch',
        sourceCrop: { top: 0, left: 0, bottom: 0, right: 0 },
        alignment: { horizontal: 'center', vertical: 'center' }
      };
      const items = [{ id: 'picture', sourceId: 'camera', frame, placement, visible: true, opacity: 1, rotation: 0 }];
      send({ type: 'configure', statsSeconds: 0.2, encoding: canvas, outputs: [] });
      send({
        type: 'stream',
        message: { kind: 'setup', id: 'camera', canvas, assets: { version: 'v', entries: [] }, serve: {} }
      });
      send({
        type: 'stream',
        message: {
          kind: 'update',
          snapshot: {
            id: 'camera',
            revision: 1,
            canvas,
            activeScene: 'main',
            sources,
            scenes: [{ id: 'main', items, audio: [] }]
          }
        }
      });
      return null;
    },
    async close() {
      child.stdin.end();
      const [code] = await stopped;
      server.close();
      await Promise.all(senders);
      if (code !== 0) throw new Error('Renderer exit ' + code);
    }
  };
}

// A serial control request starts a reader and a concurrently running publisher.
const camera = host<Awaited<ReturnType<typeof open>>, Action>({
  open: ctx => open(ctx.dataDir, ctx.bug),
  act: (app, a) => app.act(a),
  close: app => app.close()
});
type Hosts = { camera: typeof camera };
export default test<Action, undefined, Hosts>({
  id: 'live-picture',
  bug: 'no-bytes',
  hosts: { camera },
  maxSteps: 2,
  choices: w =>
    w.step === 1
      ? [choice<Action>({ op: 'burst', rate: 16 }), ...[10, 16].map(rate => choice<Action>({ op: 'paced', rate }))]
      : [choice<Action>({ op: 'observe' })],
  act(w, a) {
    w.hosts.camera.send(a);
  },
  reply(_w, { action }, result) {
    if (action.op === 'observe') expect(result, 'first-live-picture').toEqual(true);
  }
});
