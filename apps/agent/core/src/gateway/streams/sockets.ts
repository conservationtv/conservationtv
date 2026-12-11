import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdtempSync } from 'node:fs';
import { chmod, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { getLogger } from '@logtape/logtape';
import { z } from 'zod';

const logger = getLogger(['agent', 'moq', 'sockets']);

// The local sockets the agent hosts for the moq CLIs it runs, one per use per process, each named by a flag of the
// CLI's own (conservationtv/moq, CONSERVATIONTV.md there):
//
//   --relays-socket               agent ─▶ CLI   the relays to hold, `[{"url","cost","token","upstream":true}]`, always
//   (MOQ_RELAYS_SOCKET)                          the whole list: a renewed token, or a relay moved to, is a new line,
//                                                which the CLI presents in band (moq-lite-07 AUTH) or dials, without
//                                                restarting
//   --rendition-selection-socket  agent ─▶ CLI   the size a show draws an OBS input at, `{"width","height"}` or `null`
//   (MOQ_RENDITION_SELECTION_SOCKET)             for the best (output/obs/drawn-sizes.ts)
//   --status-socket               CLI ─▶ agent   how each of its relay links is doing: `connected`, `refused` (with
//   (MOQ_STATUS_SOCKET)                          the relay's kind), `goaway`, `ended`, one line per link per change,
//                                                with the link's `url` (none for a relay that reads its token from
//                                                the path: its URL is its credential), so a dual-homed CLI says
//                                                `connected` twice
//
// A client's first line is the host's secret (`MOQ_SOCKET_SECRET` in the CLI's environment), compared before anything
// else is read or sent: a Windows named pipe can be opened by any user of the machine. Every line after it is one JSON
// value. An agent → CLI socket sends its latest value as a client is admitted and every value after it, so a CLI that
// reconnects has the current one at once; the CLI keeps the last value it had while it is apart.
//
// On macOS and Linux each socket is a Unix socket in a folder of the host's own, made only for this agent (`0700`,
// each socket `0600`), beneath `/tmp`: macOS caps a socket's path at 104 bytes, which its per-user temporary folder
// alone nearly uses up. On Windows each is a named pipe. A socket's path is the same for as long as the host runs,
// whatever it carries, so a command naming it (a MediaMTX path's `runOnInit`) never changes with a renewal.

/** How long a client has to send the secret before it is let go. */
const HANDSHAKE_TIMEOUT_MS = 5_000;

/** The longest line a socket reads: a status is a few dozen bytes, and the secret 64. */
const MAX_LINE_BYTES = 4_096;

/**
 * A relay for the CLI to hold: where (the relay URL at the session's root, without its token), its cost (the lower,
 * the more traffic it is routed), the token presented to it, and that its routes come from upstream, never from the
 * other relays the CLI holds (so a camera's uplink never carries relay-to-relay traffic).
 */
export interface RelayEntry {
  url: string;
  cost: number;
  token: string;
  upstream: true;
}

/** The size an OBS input is drawn at, in canvas pixels; `null` asks for the best rendition. */
export type RenditionSelection = RenditionSize | null;

/** A size, in pixels. */
export interface RenditionSize {
  width: number;
  height: number;
}

/**
 * Why a relay refused the CLI's session or a token presented on it, as the CLI tells it from the relay's close code:
 * `expired` (0x18), `malformed` (0x16), `forbidden` (0x2, any other refusal: gatekeeper's `refused` reason included,
 * as the wire does not tell them apart), and `refused` for an application code of 401 or 403.
 */
export const RefusalKindSchema = z.enum(['expired', 'forbidden', 'malformed', 'refused']);
export type RefusalKind = z.output<typeof RefusalKindSchema>;

/** The relay link a status line is about: its URL at the session's root, for the logs; none for a path-token URL. */
const LinkSchema = { url: z.string().optional() };

/** One line a CLI sends on its status socket, about one of its relay links. */
export const MoqStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('connected'), ...LinkSchema }),
  z.object({ state: z.literal('refused'), kind: RefusalKindSchema, ...LinkSchema }),
  z.object({ state: z.literal('goaway'), ...LinkSchema }),
  z.object({ state: z.literal('ended'), ...LinkSchema })
]);
export type MoqStatus = z.output<typeof MoqStatusSchema>;

/** The relay a status is about, as its origin alone (never a path, which may hold a token), or `a relay` if unsaid. */
export function statusRelay(status: MoqStatus): string {
  if (status.url === undefined || !URL.canParse(status.url)) return 'a relay';
  return new URL(status.url).origin;
}

/** The environment a CLI is given the host's secret in. */
export interface SocketSecretEnv {
  MOQ_SOCKET_SECRET: string;
}

/** What a hosted socket is for: the flag it is named to the CLI by. */
export type SocketUse = 'relays' | 'status' | 'rendition-selection';

/** Where the host's sockets go, and on which platform: the defaults are this machine's. */
export interface MoqSocketsOptions {
  /** The folder a POSIX host makes its own folder beneath (default `/tmp`). */
  root?: string;
  platform?: NodeJS.Platform;
}

/** Calls `onLine` with each line `socket` sends, until it sends one longer than `MAX_LINE_BYTES`, which ends it. */
function readLines(socket: Socket, onLine: (line: string) => void): void {
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffered += chunk;
    for (let end = buffered.indexOf('\n'); end !== -1; end = buffered.indexOf('\n')) {
      const line = buffered.slice(0, end).replace(/\r$/u, '');
      buffered = buffered.slice(end + 1);
      onLine(line);
      if (socket.destroyed) return;
    }
    if (Buffer.byteLength(buffered) > MAX_LINE_BYTES) socket.destroy();
  });
}

/** Whether `line` is the secret, compared in constant time. */
function isSecret(line: string, secret: string): boolean {
  const given = Buffer.from(line);
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * A socket the host listens on, admitting each client that sends the secret first: `admitted` is told of it, and each
 * line it sends after (`onLine`). Any other client is let go of.
 */
abstract class HostedSocket {
  protected readonly clients = new Set<Socket>();
  /** How many clients it has admitted since it was made, gone ones included. */
  private admittedCount = 0;
  private readonly server: Server;
  readonly listening: Promise<void>;

  constructor(
    readonly path: string,
    secret: string,
    before: Promise<void>,
    posix: boolean
  ) {
    this.server = createServer(socket => this.connected(socket, secret));
    this.server.on('error', error => logger.error('A moq socket failed: {error}', { error }));
    this.listening = before.then(() => this.listen(posix));
    this.listening.catch((error: Error) => logger.error('A moq socket could not listen: {error}', { error }));
  }

  /** How many clients are admitted now. */
  get readers(): number {
    return this.clients.size;
  }

  /** How many clients it has admitted since it was made, those gone since included. */
  get admissions(): number {
    return this.admittedCount;
  }

  private async listen(posix: boolean): Promise<void> {
    // A socket left behind by an earlier host at this path (none should be: each host has a folder of its own).
    if (posix) await rm(this.path, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.path, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    if (posix) await chmod(this.path, 0o600);
  }

  private connected(socket: Socket, secret: string): void {
    let admitted = false;
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.clients.delete(socket));
    const timeout = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS);
    timeout.unref();
    readLines(socket, line => {
      if (admitted) return this.onLine(line);
      clearTimeout(timeout);
      if (!isSecret(line, secret)) {
        logger.warn('A client of a moq socket did not give its secret, so it is let go of');
        socket.destroy();
        return;
      }
      admitted = true;
      this.admittedCount += 1;
      this.clients.add(socket);
      this.admitted(socket);
    });
  }

  /** A client gave the secret. */
  protected admitted(_socket: Socket): void {}

  /** A line an admitted client sent. */
  protected onLine(_line: string): void {}

  /** Stop listening, and let every client go. Resolves once the server has closed. */
  async close(): Promise<void> {
    for (const client of this.clients) client.destroy();
    this.clients.clear();
    await this.listening.catch(() => undefined);
    if (!this.server.listening) return;
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}

/**
 * A socket the agent sends to: each client admitted is sent the latest value at once, and every value set after it,
 * one JSON line each. Setting the value it already has sends nothing.
 */
export class PushSocket<Value> extends HostedSocket {
  private line: string | undefined = undefined;

  /** The value to send from now on, to every client and each one admitted later. */
  set(value: Value): void {
    const line = `${JSON.stringify(value)}\n`;
    if (line === this.line) return;
    this.line = line;
    for (const client of this.clients) client.write(line);
  }

  protected override admitted(socket: Socket): void {
    if (this.line !== undefined) socket.write(this.line);
  }
}

/**
 * A socket a CLI tells the agent how its session is doing on: each line a status, given to `onStatus`. A line that is
 * not one is logged and passed over.
 */
export class StatusSocket extends HostedSocket {
  /** Told of each status; replaced by the latest `status` asking for this socket. */
  onStatus: (status: MoqStatus) => void = () => undefined;

  protected override onLine(line: string): void {
    const status = statusOf(line);
    if (status !== undefined) this.onStatus(status);
  }
}

/** A status line as the status it says, or undefined, logged, when it says none. */
function statusOf(line: string): MoqStatus | undefined {
  let json: unknown = undefined;
  try {
    json = JSON.parse(line);
  } catch {
    logger.warn('A moq status line is not JSON, so it is passed over');
    return undefined;
  }
  const parsed = MoqStatusSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  logger.warn('A moq status line is not a status, so it is passed over: {error}', { error: parsed.error });
  return undefined;
}

/** A hosted socket of any use, with its use and name. */
interface Hosted {
  socket: PushSocket<never> | StatusSocket;
  use: SocketUse;
  name: string;
}

/**
 * The agent's local sockets for the moq CLIs one part of it runs, each by its use and a name of its owner's (an
 * exposure, a preview, a stream): asking for one again gives the one already hosted, at the same path. Hosted until it
 * is closed, by name or with the rest.
 */
export class MoqSockets {
  /** The secret every client sends first, given to each CLI as `MOQ_SOCKET_SECRET`. */
  readonly secret = randomBytes(32).toString('hex');
  private readonly posix: boolean;
  private readonly root: string;
  /** This host's own: a folder on POSIX, a prefix of pipe names on Windows. */
  private own: string | undefined = undefined;
  private readonly hosted = new Map<string, Hosted>();
  /** Each path's last socket closing, which one hosted there next waits for. */
  private readonly closing = new Map<string, Promise<void>>();

  constructor(options: MoqSocketsOptions = {}) {
    this.posix = (options.platform ?? process.platform) !== 'win32';
    this.root = options.root ?? '/tmp';
  }

  /** The environment a CLI is given its secret in. */
  get env(): SocketSecretEnv {
    return { MOQ_SOCKET_SECRET: this.secret };
  }

  /** Where the socket for `use` by `name` is, hosted or not: the same for as long as the host runs. */
  pathOf(use: SocketUse, name: string): string {
    const id = createHash('sha256').update(`${use}\0${name}`).digest('base64url').slice(0, 16);
    if (!this.posix) return `\\\\.\\pipe\\${this.ownPrefix()}-${id}`;
    return join(this.ownFolder(), `${id}.sock`);
  }

  /** The relays socket by `name`: the relays the CLI is to hold (`--relays-socket`). */
  relays(name: string): PushSocket<RelayEntry[]> {
    return this.host('relays', name, path => new PushSocket<RelayEntry[]>(...this.socketArgs(path)));
  }

  /** The rendition selection socket by `name`: the size an input is drawn at (`--rendition-selection-socket`). */
  renditionSelection(name: string): PushSocket<RenditionSelection> {
    const make = (path: string) => new PushSocket<RenditionSelection>(...this.socketArgs(path));
    return this.host('rendition-selection', name, make);
  }

  /** The status socket by `name`, telling `onStatus` each status from now on (`--status-socket`). */
  status(name: string, onStatus: (status: MoqStatus) => void): StatusSocket {
    const socket = this.host('status', name, path => new StatusSocket(...this.socketArgs(path)));
    socket.onStatus = onStatus;
    return socket;
  }

  /**
   * How many clients the socket for `use` by `name` has admitted since it was hosted, those gone since included: none
   * while it is not hosted.
   */
  admissions(use: SocketUse, name: string): number {
    return this.hosted.get(this.pathOf(use, name))?.socket.admissions ?? 0;
  }

  /** Stop hosting the socket for `use` by `name`, if it is hosted. */
  close(use: SocketUse, name: string): Promise<void> {
    const path = this.pathOf(use, name);
    const hosted = this.hosted.get(path);
    if (hosted === undefined) return this.closing.get(path) ?? Promise.resolve();
    this.hosted.delete(path);
    const closed = hosted.socket.close().then(() => this.unlinked(path));
    this.closing.set(path, closed);
    void closed.then(() => {
      if (this.closing.get(path) === closed) this.closing.delete(path);
    });
    return closed;
  }

  /** Stop hosting every socket but those named in `kept`, as `[use, name]`. */
  async keep(kept: Iterable<readonly [SocketUse, string]>): Promise<void> {
    const keep = new Set([...kept].map(([use, name]) => this.pathOf(use, name)));
    const gone: [SocketUse, string][] = [];
    for (const [path, { use, name }] of this.hosted) if (!keep.has(path)) gone.push([use, name]);
    await Promise.all(gone.map(([use, name]) => this.close(use, name)));
  }

  /** Stop hosting every socket, and remove the host's folder. */
  async dispose(): Promise<void> {
    await this.keep([]);
    await Promise.all(this.closing.values());
    if (this.posix && this.own !== undefined) await rm(this.own, { recursive: true, force: true });
    this.own = undefined;
  }

  private host<Socket extends Hosted['socket']>(use: SocketUse, name: string, make: (path: string) => Socket): Socket {
    const path = this.pathOf(use, name);
    const hosted = this.hosted.get(path);
    if (hosted !== undefined) {
      // SAFETY: a path is made from its use, and each use is hosted by one kind of socket.
      return hosted.socket as Socket;
    }
    const socket = make(path);
    this.hosted.set(path, { socket, use, name });
    return socket;
  }

  private socketArgs(path: string): [string, string, Promise<void>, boolean] {
    return [path, this.secret, this.closing.get(path) ?? Promise.resolve(), this.posix];
  }

  /** The socket file at `path` gone, unless another socket is hosted there since. */
  private async unlinked(path: string): Promise<void> {
    if (!this.posix || this.hosted.has(path)) return;
    await rm(path, { force: true });
  }

  /** This host's folder, made on first use: only the agent's user may enter it. */
  private ownFolder(): string {
    if (this.own === undefined) {
      this.own = mkdtempSync(join(this.root, 'ctv-'));
      chmodSync(this.own, 0o700);
    }
    return this.own;
  }

  /** This host's prefix of pipe names, made on first use. */
  private ownPrefix(): string {
    if (this.own === undefined) this.own = `ctv-${randomBytes(6).toString('hex')}`;
    return this.own;
  }
}
