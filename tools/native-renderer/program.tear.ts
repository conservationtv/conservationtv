import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { choice, expect, host, test } from '@anomaly/tear/mbt';

const binary =
  process.env.PROGRAM ?? fileURLToPath(new URL('../../target/debug/examples/native_program', import.meta.url));
const encoding = { width: 640, height: 360, fps: 30, bitrateKbps: 1500, keyframeSeconds: 1 };
type Codec = 'h264' | 'hevc';
type Action = { op: Codec | 'start' | 'stop' | 'standby' | 'native' };
type Stream = { codec_name: string; width?: number };

// The standby segment is itself decodable video. Check the live size to catch a failed publisher.
function tracks(port: number, live: boolean) {
  let streams: Stream[] = [];
  const deadline = Date.now() + 6000;
  do {
    // A successful probe can still describe the previous publisher until MediaMTX switches the track.
    const probe = spawnSync(
      'ffprobe',
      [
        '-v',
        'quiet',
        '-rtsp_transport',
        'tcp',
        '-analyzeduration',
        '450000',
        '-probesize',
        '500000',
        '-show_entries',
        'stream=codec_name,width',
        '-of',
        'json',
        'rtsp://127.0.0.1:' + port + '/show/program'
      ],
      { encoding: 'utf8', timeout: 3500 }
    );
    if (probe.error) throw probe.error;
    streams = probe.status === 0 ? (JSON.parse(probe.stdout).streams ?? []) : [];
    const width = streams.find(s => s.width)?.width;
    if (width && (width === encoding.width) === live) break;
  } while (Date.now() < deadline);
  return { codecs: streams.map(s => s.codec_name).sort(), live: streams.some(s => s.width === encoding.width) };
}

function launch(root: string, codec: Codec) {
  const dir = mkdtempSync(join(root, 'program-'));
  const file = join(dir, 'page.html');
  writeFileSync(file, '<!doctype html><style>html { background:green }</style>');
  const env = { ...process.env };
  if (codec === 'hevc') env.AGENT_NATIVE_VIDEO_CODEC = codec;
  else delete env.AGENT_NATIVE_VIDEO_CODEC;
  const child = spawn(binary, [join(dir, 'agent'), JSON.stringify(encoding), file], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 75000
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const finished = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  return {
    async run(op: Action['op']) {
      if (op !== 'h264' && op !== 'hevc') child.stdin.write(op + '\n');
      const { value, done } = await lines.next();
      if (done) throw new Error('Programme harness stopped at ' + op);
      const report = JSON.parse(value);
      if (report.done && report.done !== op) throw new Error('Unexpected response ' + value);
      // MediaMTX reloads the file asynchronously after a change of standby tracks.
      if (op === 'native' || op === 'standby') await new Promise(r => setTimeout(r, 500));
      return tracks((report.ready ?? report.ports).rtsp, op === 'start');
    },
    async close() {
      child.stdin.end();
      try {
        const code = await finished;
        if (code !== 0) throw new Error('Programme harness exit ' + code);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };
}

interface Programme {
  start(codec: Codec): ReturnType<typeof launch>;
  app?: ReturnType<typeof launch>;
}

const program = host<Programme, Action>({
  open: ctx => ({
    start: codec => launch(ctx.dataDir, ctx.bug === 'wrong-codec' ? (codec === 'hevc' ? 'h264' : 'hevc') : codec)
  }),
  act(app, { op }) {
    if (op === 'hevc' || op === 'h264') app.app = app.start(op);
    if (!app.app) throw new Error('Expected a codec first');
    return app.app.run(op);
  },
  close: app => app.app?.close()
});

// One serial agent owns the programme. Its renderer, standby publisher and readers run concurrently.
type Hosts = { program: typeof program };
type State = { codec: Codec };
export default test<Action, State, Hosts>({
  id: 'programme-tracks',
  bug: 'wrong-codec',
  hosts: { program },
  state: () => ({ codec: 'h264' }),
  maxSteps: 6,
  choices(w) {
    const sequence: Action['op'][][] = [
      ['h264', 'hevc'],
      ['start'],
      ['stop'],
      ['standby', 'native'],
      ['native'],
      ['start']
    ];
    return sequence[w.step - 1]!.map(op => choice<Action>({ op }));
  },
  act(w, a) {
    if (a.op === 'h264' || a.op === 'hevc') w.state.codec = a.op;
    w.hosts.program.send(a);
  },
  reply(w, { action }, result) {
    const codec = action.op === 'standby' ? 'h264' : w.state.codec;
    expect(result, 'live-and-standby-codecs').toEqual({ codecs: ['aac', codec], live: action.op === 'start' });
  }
});
