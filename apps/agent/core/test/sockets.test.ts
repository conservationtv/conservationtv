import { existsSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MoqSockets, type MoqStatus, statusRelay, type RelayEntry } from '../src/gateway/streams/sockets.ts';

// The agent's local sockets for the moq CLIs it runs, driven by clients that speak as the CLI does: the secret as the
// first line, then JSON lines.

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

/** A client of the socket at `path`: every line it is sent, and whether it has been let go of. */
interface Client {
  socket: Socket;
  lines: string[];
  closed: Promise<void>;
  /** Resolves once it has been sent `count` lines in all. */
  received(count: number): Promise<string[]>;
}

/** Connects to `path` and sends `first` as its first line, as the CLI sends the secret. */
async function client(path: string, first?: string): Promise<Client> {
  const socket = connect(path);
  clients.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.on('error', () => undefined);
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
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  if (first !== undefined) socket.write(`${first}\n`);
  const received = async (count: number) => {
    while (lines.length < count) await new Promise<void>(resolve => waiting.push(resolve));
    return lines.slice(0, count);
  };
  return { socket, lines, closed, received };
}

/** Waits until `check` holds, for at most a second. */
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const relay = (token: string): RelayEntry[] => [
  { url: 'https://relay.example/test/org/delivery', cost: 1, token, upstream: true }
];

describe('agent-hosted moq sockets', () => {
  it('hosts each socket in a folder of its own, at a path short enough for macOS, the same however often asked', async () => {
    const sockets = host();
    const relays = sockets.relays('exposure-0198c9f2-1d1e-7c3a-9f00-1234567890ab');
    await relays.listening;
    expect(relays.path.length).toBeLessThan(104);
    expect(relays.path).toBe(sockets.pathOf('relays', 'exposure-0198c9f2-1d1e-7c3a-9f00-1234567890ab'));
    expect(sockets.relays('exposure-0198c9f2-1d1e-7c3a-9f00-1234567890ab')).toBe(relays);
    // Each use has its own socket, for the same name.
    expect(sockets.pathOf('status', 'x')).not.toBe(sockets.pathOf('relays', 'x'));
    expect(statSync(dirname(relays.path)).mode & 0o777).toBe(0o700);
    expect(statSync(relays.path).mode & 0o777).toBe(0o600);
    expect(sockets.env).toEqual({ MOQ_SOCKET_SECRET: sockets.secret });
    expect(sockets.secret).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('names a Windows named pipe of its own for each socket', () => {
    const sockets = new MoqSockets({ platform: 'win32' });
    expect(sockets.pathOf('relays', 'a')).toMatch(/^\\\\\.\\pipe\\ctv-[0-9a-f]{12}-[\w-]{16}$/u);
    expect(sockets.pathOf('relays', 'a')).not.toBe(sockets.pathOf('relays', 'b'));
  });

  it('sends an admitted client the latest value at once, and every new one after', async () => {
    const sockets = host();
    const relays = sockets.relays('e1');
    relays.set(relay('first'));
    await relays.listening;
    const cli = await client(relays.path, sockets.secret);
    expect(await cli.received(1)).toEqual([JSON.stringify(relay('first'))]);
    relays.set(relay('renewed'));
    // The same again sends nothing.
    relays.set(relay('renewed'));
    relays.set(relay('again'));
    const lines = await cli.received(3);
    expect(lines).toEqual([relay('first'), relay('renewed'), relay('again')].map(value => JSON.stringify(value)));
    expect(relays.readers).toBe(1);
  });

  it('sends nothing until it has a value, then sends it', async () => {
    const sockets = host();
    const selection = sockets.renditionSelection('stream-1');
    await selection.listening;
    const cli = await client(selection.path, sockets.secret);
    await until(() => selection.readers === 1);
    expect(cli.lines).toEqual([]);
    selection.set(null);
    selection.set({ width: 640, height: 360 });
    expect(await cli.received(2)).toEqual(['null', '{"width":640,"height":360}']);
  });

  it('lets a client go that gives the wrong secret, or none in time, before sending it anything', async () => {
    const sockets = host();
    const relays = sockets.relays('e1');
    relays.set(relay('secret-token'));
    await relays.listening;
    const stranger = await client(relays.path, 'not-the-secret');
    await stranger.closed;
    expect(stranger.lines).toEqual([]);
    expect(relays.readers).toBe(0);
    // A first line longer than any secret, never ended, is let go of too.
    const flood = await client(relays.path);
    flood.socket.write('x'.repeat(10_000));
    await flood.closed;
    expect(flood.lines).toEqual([]);
  });

  it('sends a client that reconnects the latest value, and forgets one that has gone', async () => {
    const sockets = host();
    const relays = sockets.relays('e1');
    relays.set(relay('first'));
    await relays.listening;
    const before = await client(relays.path, sockets.secret);
    await before.received(1);
    before.socket.destroy();
    await until(() => relays.readers === 0);
    relays.set(relay('while-away'));
    const after = await client(relays.path, sockets.secret);
    expect(await after.received(1)).toEqual([JSON.stringify(relay('while-away'))]);
    expect(relays.readers).toBe(1);
  });

  it("tells the status socket's owner of each status the CLI sends, passing over anything else", async () => {
    const sockets = host();
    const statuses: MoqStatus[] = [];
    const status = sockets.status('e1', next => statuses.push(next));
    await status.listening;
    const cli = await client(status.path, sockets.secret);
    cli.socket.write('{"state":"connected"}\n');
    cli.socket.write('not json\n{"state":"unknown"}\n{"state":"refused","kind":"unheard-of"}\n');
    // Split across writes, as a stream may deliver it.
    cli.socket.write('{"state":"refused",');
    cli.socket.write('"kind":"expired"}\n{"state":"goaway"}\r\n{"state":"ended"}\n');
    await until(() => statuses.length === 4);
    expect(statuses).toEqual([
      { state: 'connected' },
      { state: 'refused', kind: 'expired' },
      { state: 'goaway' },
      { state: 'ended' }
    ]);
    // Asked for again, the same socket tells the new owner.
    const later: MoqStatus[] = [];
    expect(sockets.status('e1', next => later.push(next))).toBe(status);
    cli.socket.write('{"state":"refused","kind":"forbidden"}\n');
    await until(() => later.length === 1);
    expect(later).toEqual([{ state: 'refused', kind: 'forbidden' }]);
  });

  it("keeps the link's url a status line names, per link, and says only its relay's origin", async () => {
    const sockets = host();
    const statuses: MoqStatus[] = [];
    const status = sockets.status('e2', next => statuses.push(next));
    await status.listening;
    const cli = await client(status.path, sockets.secret);
    const ldn = 'https://ldn.example/staging/org/delivery';
    const ams = 'https://ams.example/staging/org/delivery';
    cli.socket.write(`{"state":"connected","url":"${ldn}"}\n{"state":"connected","url":"${ams}"}\n`);
    cli.socket.write(`{"state":"refused","kind":"expired","url":"${ams}"}\n{"state":"ended"}\n`);
    await until(() => statuses.length === 4);
    expect(statuses).toEqual([
      { state: 'connected', url: ldn },
      { state: 'connected', url: ams },
      { state: 'refused', kind: 'expired', url: ams },
      { state: 'ended' }
    ]);
    expect(statuses.map(statusRelay)).toEqual([
      'https://ldn.example',
      'https://ams.example',
      'https://ams.example',
      'a relay'
    ]);
  });

  it('reads nothing a client sends before its secret as a status', async () => {
    const sockets = host();
    const statuses: MoqStatus[] = [];
    const status = sockets.status('e1', next => statuses.push(next));
    await status.listening;
    const stranger = await client(status.path, '{"state":"refused","kind":"expired"}');
    await stranger.closed;
    expect(statuses).toEqual([]);
  });

  it('stops hosting a socket closed, removing its file, and hosts one again at the same path', async () => {
    const sockets = host();
    const relays = sockets.relays('e1');
    relays.set(relay('first'));
    await relays.listening;
    const cli = await client(relays.path, sockets.secret);
    await cli.received(1);
    await sockets.close('relays', 'e1');
    await cli.closed;
    expect(existsSync(relays.path)).toBe(false);
    const again = sockets.relays('e1');
    expect(again).not.toBe(relays);
    expect(again.path).toBe(relays.path);
    again.set(relay('second'));
    await again.listening;
    const next = await client(again.path, sockets.secret);
    expect(await next.received(1)).toEqual([JSON.stringify(relay('second'))]);
  });

  it('hosts again at once a socket still closing, without the close taking the new one with it', async () => {
    const sockets = host();
    const first = sockets.relays('e1');
    await first.listening;
    const closing = sockets.close('relays', 'e1');
    const second = sockets.relays('e1');
    second.set(relay('second'));
    await closing;
    await second.listening;
    expect(existsSync(second.path)).toBe(true);
    const cli = await client(second.path, sockets.secret);
    expect(await cli.received(1)).toEqual([JSON.stringify(relay('second'))]);
  });

  it('keeps only the sockets named, and removes everything on dispose', async () => {
    const sockets = new MoqSockets();
    const kept = sockets.relays('kept');
    const dropped = sockets.status('dropped', () => undefined);
    await Promise.all([kept.listening, dropped.listening]);
    await sockets.keep([['relays', 'kept']]);
    expect(existsSync(kept.path)).toBe(true);
    expect(existsSync(dropped.path)).toBe(false);
    const folder = dirname(kept.path);
    await sockets.dispose();
    expect(existsSync(folder)).toBe(false);
  });
});
