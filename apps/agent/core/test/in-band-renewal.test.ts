import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { renderConfig } from '../src/gateway/streams/config.ts';
import { DEFAULT_MEDIAMTX_PORTS } from '../src/gateway/streams/ports.ts';
import { localReach } from '../src/gateway/streams/reach.ts';
import { MoqSockets } from '../src/gateway/streams/sockets.ts';
import { DrawnSizes } from '../src/output/obs/drawn-sizes.ts';
import { carriesOn, type Delivery, relayStore, type RelayStore } from '../src/output/obs/relay.ts';
import type { Time } from '../src/time.ts';

// What renewing a MoQ credential in band means for the agent's long-lived moq CLIs: the processes and the config that
// runs them stay the same, and only what the agent sends on their sockets changes.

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

/** A clock that moves only when told, by setting `at`. */
interface Clock extends Time {
  at: number;
}

/** A clock that moves only when told; nothing waits on its timers here. */
function clock(start = 1_000_000): Clock {
  const time = { at: start, now: () => time.at, after: () => () => undefined };
  return time;
}

const MINUTE = 60_000;

/** What sets a MoQ read apart. */
interface ByMoq {
  protocol: 'moq';
}

/** A read of a stream by MoQ. */
type MoqDelivery = Extract<Delivery, ByMoq>;

/** A MoQ read of exposure `e1`, from `relay`, admitted by `token` until `expiresAt`. */
function moqRead(token: string, expiresAt: number, relay = 'https://ldn.example/test/org/e1'): MoqDelivery {
  return { protocol: 'moq', url: relay, token, broadcast: 'live.hang', fallbacks: [], exposureId: 'e1', expiresAt };
}

/** A relay's store, with what it asks and runs recorded, and each ask answered by the next of `answers`. */
function relay(time: Time, answers: Delivery[]) {
  const asked: number[] = [];
  const runs: Delivery[] = [];
  const ended: (Delivery | undefined)[] = [];
  const store: RelayStore = relayStore('s1', {
    time,
    ask: () => {
      asked.push(time.now());
      const next = answers.shift();
      return next === undefined ? Promise.reject(new Error('no answer')) : Promise.resolve(next);
    },
    run: (_seq, delivery) => {
      runs.push(delivery);
      return Promise.resolve();
    }
  });
  store.on('ended', ({ read }) => ended.push(read));
  return { store, asked, runs, ended };
}

/** Lets the store's effects (each ask and run, promises) settle. */
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

describe("an OBS input's relay", () => {
  it('carries on with a MoQ read from the same relay whatever its token, and not with another relay or exposure', () => {
    const running = moqRead('t1', 0);
    expect(carriesOn(running, moqRead('t2', 1))).toBe(true);
    expect(carriesOn(running, moqRead('t2', 1, 'https://ams.example/test/org/e1'))).toBe(false);
    expect(carriesOn(running, { ...moqRead('t2', 1), exposureId: 'e2' })).toBe(false);
    expect(carriesOn(running, { ...moqRead('t2', 1), broadcast: 'live.hang/transcode.hang' })).toBe(false);
  });

  it('keeps its process across a renewed MoQ read, holding the renewal from then on', async () => {
    const time = clock();
    const first = moqRead('t1', time.at + 15 * MINUTE);
    const renewed = moqRead('t2', time.at + 30 * MINUTE);
    const { store, asked, runs, ended } = relay(time, [first, renewed]);
    store.trigger.started({ at: time.now() });
    await settled();
    expect(runs).toEqual([first]);
    store.trigger.ran({ seq: 1, at: time.now() });
    const { ask } = store.getSnapshot().context;
    expect(ask).toEqual({ status: 'holding', until: first.expiresAt - 3 * MINUTE });
    // Its renewal is due: asked, answered, and carried on with, the process the same.
    time.at = first.expiresAt - 3 * MINUTE;
    store.trigger.askDue({ at: time.now() });
    await settled();
    expect(asked).toHaveLength(2);
    expect(ended).toEqual([]);
    expect(runs).toEqual([first]);
    const { latest, run } = store.getSnapshot().context;
    expect(latest).toEqual(renewed);
    expect(run).toMatchObject({ status: 'running', seq: 1, delivery: first });
  });

  it('ends at once for a read it cannot carry on with, for the next relay to start with it', async () => {
    const time = clock();
    const first = moqRead('t1', time.at + 15 * MINUTE);
    const moved = moqRead('t2', time.at + 30 * MINUTE, 'https://ams.example/test/org/e1');
    const { store, ended } = relay(time, [first, moved]);
    store.trigger.started({ at: time.now() });
    await settled();
    store.trigger.ran({ seq: 1, at: time.now() });
    time.at = first.expiresAt - 3 * MINUTE;
    store.trigger.askDue({ at: time.now() });
    await settled();
    expect(ended).toEqual([moved]);
    expect(store.getSnapshot().context.ask.status).toBe('stopped');
  });

  it('asks again at once when the relay refuses its token as expired, however long it was held for', async () => {
    const time = clock();
    const first = moqRead('t1', time.at + 15 * MINUTE);
    const renewed = moqRead('t2', time.at + 30 * MINUTE);
    const { store, asked, ended } = relay(time, [first, renewed]);
    store.trigger.started({ at: time.now() });
    await settled();
    store.trigger.ran({ seq: 1, at: time.now() });
    time.at += MINUTE;
    store.trigger.expired({ at: time.now() });
    await settled();
    expect(asked).toEqual([time.at - MINUTE, time.at]);
    expect(store.getSnapshot().context.latest).toEqual(renewed);
    expect(ended).toEqual([]);
  });
});

/** A client of a socket, and every line it has been sent. */
interface Reader {
  lines: string[];
  socket: Socket;
}

/** A client admitted to the socket at `path`, with every line it is sent. */
async function reader(path: string, secret: string): Promise<Reader> {
  const socket = connect(path);
  clients.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const lines: string[] = [];
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffered += chunk;
    const parts = buffered.split('\n');
    buffered = parts.pop() ?? '';
    lines.push(...parts);
  });
  socket.write(`${secret}\n`);
  return { lines, socket };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe('the sizes OBS draws its inputs at', () => {
  it("are sent on each stream's rendition selection socket: the latest as a relay connects, larger at once", async () => {
    const sockets = host();
    const sizes = new DrawnSizes(sockets);
    const path = sizes.path('s1');
    expect(path).toBe(sockets.pathOf('rendition-selection', 's1'));
    // With no relay reading it, a smaller size than the best is taken at once, whole pixels rounded up.
    sizes.draw(new Map([['s1', { width: 639.5, height: 359.2 }]]));
    await sockets.renditionSelection('s1').listening;
    const cli = await reader(path, sockets.secret);
    await until(() => cli.lines.length === 1);
    expect(cli.lines).toEqual(['{"width":640,"height":360}']);
    sizes.draw(new Map([['s1', { width: 1280, height: 720 }]]));
    await until(() => cli.lines.length === 2);
    // Smaller waits while a relay reads it; a stream no show places is sent the best at once.
    sizes.draw(new Map([['s1', { width: 320, height: 180 }]]));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(cli.lines).toHaveLength(2);
    sizes.draw(undefined);
    await until(() => cli.lines.length === 3);
    expect(cli.lines).toEqual(['{"width":640,"height":360}', '{"width":1280,"height":720}', 'null']);
    expect(sizes.path('s1')).toBe(path);
    await sizes.close();
  });
});

describe("an exposure's publisher, as MediaMTX runs it", () => {
  const ports = DEFAULT_MEDIAMTX_PORTS;
  const reach = localReach(ports);
  const exposureId = '0198c9f2-1d1e-7c3a-9f00-1234567890ab';
  const paths = [{ name: 'camera-1', exposureId, source: { url: 'rtsp://camera.local/stream' } }];

  /** MediaMTX's config publishing the exposure with `token`. */
  function rendered(sockets: MoqSockets, token: string) {
    const publisher = {
      exposureId,
      path: 'camera-1',
      connect: 'https://ldn.example/test/org/delivery',
      token,
      broadcast: 'live.hang'
    };
    const publishing = { moq: '/opt/moq', publishers: [publisher], sockets };
    return renderConfig({ ports, reach, paths, previews: [], publishing, forwards: [], available: 'hook' });
  }

  it('names its sockets and never its relay or token, so a renewal leaves the config as it was', async () => {
    const sockets = host();
    const first = await rendered(sockets, 'first-token');
    expect(first).toContain(`'--relays-socket' '${sockets.pathOf('relays', exposureId)}'`);
    expect(first).toContain(`'--status-socket' '${sockets.pathOf('status', exposureId)}'`);
    expect(first).not.toContain('first-token');
    expect(first).not.toContain('ldn.example');
    expect(first).not.toContain(sockets.secret);
    expect(await rendered(sockets, 'renewed-token')).toBe(first);
  });
});
