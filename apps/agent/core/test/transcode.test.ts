import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Run } from '@conservationtv/converge/process';
import { afterEach, describe, expect, it } from 'vitest';
import { moqTranscodeArgs, sourceBroadcast } from '../src/binaries/moq.ts';
import type { MoqPublisher } from '../src/gateway/streams/config.ts';
import type { TranscodedSize } from '../src/gateway/streams/sizes.ts';
import { MoqSockets, type RelayEntry } from '../src/gateway/streams/sockets.ts';
import {
  hostTranscoderSockets,
  pidfileTranscoders,
  type TranscoderProcess,
  Transcoders,
  transcoderName,
  transcoderSockets,
  transcoderStatus
} from '../src/gateway/streams/transcode.ts';

// An exposure's made sizes, made by upstream's `moq transcode` in a process of its own beside its publisher, which the
// agent runs while the exposure has some, holding the publisher's relays on sockets of its own.

const hosts: MoqSockets[] = [];
const clients: Socket[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await Promise.all(hosts.splice(0).map(host => host.dispose()));
});

function host(): MoqSockets {
  const made = new MoqSockets();
  hosts.push(made);
  return made;
}

/** A CLI's connection to the socket at `path`, once hosted, having sent `secret`: each line it is sent, in turn. */
async function client(sockets: MoqSockets, use: 'relays' | 'status', exposureId: string) {
  const name = transcoderName(exposureId);
  const hosted = use === 'relays' ? sockets.relays(name) : sockets.status(name, () => undefined);
  await hosted.listening;
  const socket = connect(transcoderSockets(sockets, exposureId)[use]);
  clients.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const lines: string[] = [];
  const waiting: (() => void)[] = [];
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffered += chunk;
    const parts = buffered.split('\n');
    buffered = parts.pop() ?? '';
    lines.push(...parts);
    for (const wake of waiting.splice(0)) wake();
  });
  socket.write(`${sockets.secret}\n`);
  /** The first `count` lines it is sent, once it has been, each the relays socket's list. */
  const received = async (count: number): Promise<RelayEntry[][]> => {
    while (lines.length < count) await new Promise<void>(resolve => waiting.push(resolve));
    return lines.slice(0, count).map(line => JSON.parse(line));
  };
  return { socket, received };
}

/** Exposure `exposureId`'s publisher at ldn, with ams as its standby, admitted by `token`, making `transcoded`. */
function publisher(exposureId: string, transcoded: TranscodedSize[], token: string | null = 'token-1'): MoqPublisher {
  return {
    exposureId,
    path: `${exposureId}/cam`,
    connect: `https://ldn.relay.example/test/org/${exposureId}`,
    standby: `https://ams.relay.example/test/org/${exposureId}`,
    ...(token !== null && { token }),
    broadcast: 'live.hang',
    sizes: { camera: [], transcoded }
  };
}

const SIZES = [
  { shortSide: 720, bitrate: 2_500_000 },
  { shortSide: 360, bitrate: 600_000 }
];

/** Transcoders run by stand-ins recording what each is asked to run, and whether it was stopped. */
function transcoders(sockets: MoqSockets, leftBehind: string[] = []) {
  const runs = new Map<string, Run[]>();
  const stopped: string[] = [];
  const probes = new Map<string, () => boolean>();
  const made = new Transcoders(
    (exposureId, answering): TranscoderProcess => {
      probes.set(exposureId, answering);
      return {
        ensure: async run => {
          runs.set(exposureId, [...(runs.get(exposureId) ?? []), run]);
          await run.prepare?.(AbortSignal.timeout(1_000));
          return 1;
        },
        stop: () => {
          stopped.push(exposureId);
          return Promise.resolve();
        },
        dispose: () => undefined
      };
    },
    () => Promise.resolve(leftBehind)
  );
  const set = (publishers: MoqPublisher[]) => made.set({ moq: '/opt/moq', sockets, publishers });
  return { made, set, runs, stopped, probes };
}

/** Lets the stand-ins' promises settle. */
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

describe("a transcoder's moq CLI", () => {
  it('makes each size as a --rung of its shorter side and bitrate, publishing beside the broadcast it reads', () => {
    expect(moqTranscodeArgs('live.hang', SIZES)).toEqual([
      '--connect-version',
      'moq-lite-07',
      '--connect-timeout',
      '5s',
      '--broadcast',
      'live.hang',
      'transcode',
      '--rung',
      '720:2500000',
      '--rung',
      '360:600000'
    ]);
  });

  it("finds the publisher's broadcast beneath the one it publishes", () => {
    expect(sourceBroadcast('live.hang/transcode.hang')).toBe('live.hang');
    expect(sourceBroadcast('live.hang')).toBe('live.hang');
  });
});

describe("an exposure's transcoder", () => {
  it('is not run for an exposure with no made sizes, or one at a relay that reads its token from the path', async () => {
    const { set, runs } = transcoders(host());
    set([publisher('e1', []), publisher('e2', SIZES, null), { ...publisher('e3', []), sizes: undefined }]);
    await settled();
    expect(runs.size).toBe(0);
  });

  it('runs moq transcode with sockets of its own, apart from the publisher, their secret in its environment', async () => {
    const sockets = host();
    const { set, runs } = transcoders(sockets);
    set([publisher('e1', SIZES)]);
    await settled();
    const paths = transcoderSockets(sockets, 'e1');
    expect(runs.get('e1')).toMatchObject([
      {
        binary: '/opt/moq',
        args: moqTranscodeArgs('live.hang', SIZES),
        env: {
          NO_COLOR: '1',
          MOQ_SOCKET_SECRET: sockets.secret,
          MOQ_RELAYS_SOCKET: paths.relays,
          MOQ_STATUS_SOCKET: paths.status
        }
      }
    ]);
    expect([paths.relays, paths.status]).not.toContain(sockets.pathOf('relays', 'e1'));
    expect([paths.relays, paths.status]).not.toContain(sockets.pathOf('status', 'e1'));
  });

  it("is sent the publisher's relays, and a renewed token without starting again", async () => {
    const sockets = host();
    hostTranscoderSockets(sockets, publisher('e1', SIZES), () => undefined);
    const { set, runs } = transcoders(sockets);
    set([publisher('e1', SIZES)]);
    const cli = await client(sockets, 'relays', 'e1');
    const [first] = await cli.received(1);
    expect(first).toEqual([
      { url: 'https://ldn.relay.example/test/org/e1', cost: 1, token: 'token-1', upstream: true },
      { url: 'https://ams.relay.example/test/org/e1', cost: 100, token: 'token-1', upstream: true }
    ]);

    const renewed = publisher('e1', SIZES, 'token-2');
    hostTranscoderSockets(sockets, renewed, () => undefined);
    set([renewed]);
    const [, second] = await cli.received(2);
    expect(second?.map(entry => entry.token)).toEqual(['token-2', 'token-2']);
    const keys = (runs.get('e1') ?? []).map(run => run.key);
    expect(new Set(keys).size).toBe(1);
  });

  it('starts again, alone, when its sizes change, and is stopped once it has none', async () => {
    const { set, runs, stopped } = transcoders(host());
    set([publisher('e1', SIZES), publisher('e2', SIZES)]);
    set([publisher('e1', [{ shortSide: 360, bitrate: 600_000 }]), publisher('e2', SIZES)]);
    await settled();
    const keys = (exposureId: string) => (runs.get(exposureId) ?? []).map(run => run.key);
    expect(new Set(keys('e1')).size).toBe(2);
    expect(runs.get('e1')?.at(-1)?.args.slice(-2)).toEqual(['--rung', '360:600000']);
    expect(new Set(keys('e2')).size).toBe(1);
    expect(stopped).toEqual([]);

    set([publisher('e1', []), publisher('e2', SIZES)]);
    await settled();
    expect(stopped).toEqual(['e1']);
    set([]);
    await settled();
    expect(stopped).toEqual(['e1', 'e2']);
  });

  it('stops, on its first set, a transcoder an earlier agent left behind for an exposure not wanted now', async () => {
    const { set, runs, stopped, probes } = transcoders(host(), ['e1', 'e9']);
    set([publisher('e1', SIZES)]);
    await settled();
    await settled();
    // e9's left-behind process is stopped (taken to answer, so its pidfile's process is found), and nothing runs it.
    expect(stopped).toEqual(['e9']);
    expect(probes.get('e9')?.()).toBe(true);
    expect(runs.has('e9')).toBe(false);
    // e1 is wanted: its own process carries on, ensured with the one run it has.
    expect(new Set(runs.get('e1')?.map(run => run.key)).size).toBe(1);
    // Only the first set looks.
    set([publisher('e1', SIZES)]);
    await settled();
    expect(stopped).toEqual(['e9']);
  });

  it("finds the exposures whose transcoder's pidfile is left beneath its folder", async () => {
    const directory = mkdtempSync(join(tmpdir(), 'transcode-'));
    try {
      mkdirSync(join(directory, 'e1'));
      writeFileSync(join(directory, 'e1', 'moq.pid'), '123');
      mkdirSync(join(directory, 'e2'));
      writeFileSync(join(directory, 'e2', 'moq.log'), '');
      expect(await pidfileTranscoders(directory)()).toEqual(['e1']);
      expect(await pidfileTranscoders(join(directory, 'none'))()).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('answers once it reaches its status socket after it starts, never for one before it', async () => {
    const sockets = host();
    hostTranscoderSockets(sockets, publisher('e1', SIZES), () => undefined);
    const { set, probes } = transcoders(sockets);
    set([publisher('e1', SIZES)]);
    await settled();
    const answering = probes.get('e1')!;
    expect(answering()).toBe(false);
    const cli = await client(sockets, 'status', 'e1');
    await expect.poll(answering).toBe(true);

    // Its sizes change: the one before has been admitted, and the new one has not reached the socket yet.
    cli.socket.destroy();
    set([publisher('e1', [{ shortSide: 360, bitrate: 600_000 }])]);
    await settled();
    expect(answering()).toBe(false);
    await client(sockets, 'status', 'e1');
    await expect.poll(answering).toBe(true);
  });

  it("has the publisher's credential asked for again at once when a relay refuses its token as expired", () => {
    const expired: string[] = [];
    const reach = { expired: (exposureId: string) => expired.push(exposureId) };
    transcoderStatus('e1', { state: 'refused', kind: 'expired', url: 'https://ldn.relay.example/test' }, reach);
    transcoderStatus('e1', { state: 'refused', kind: 'forbidden' }, reach);
    transcoderStatus('e1', { state: 'connected' }, reach);
    expect(expired).toEqual(['e1']);
  });
});
