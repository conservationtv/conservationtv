import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// How big each stream OBS plays is drawn, told to the relay playing it by MoQ (relay.ts), so that it sends the
// rendition that suits: `moq export rtmp --control <url>` follows the size at `url` and switches renditions
// mid-stream, at a keyframe, so OBS's input never reconnects (CONSERVATIONTV.md in conservationtv/moq).
//
// The agent serves each stream's size as Server-Sent Events, from a server on loopback of the same kind as the hold
// server (mediamtx/hold.ts): a port of the system's choosing, and a secret in the path that keeps anything else on the
// machine from reading it. Each `target` event's data is the size, `{"width":W,"height":H}` in the show's canvas
// pixels, or `null` for the best rendition, which is what a stream no show places gets. The URL is the same for as
// long as the server listens, so a relay's arguments, and so its process, never change with the size.
//
// A stream is switched up as soon as it is drawn larger, and down only once it has been drawn smaller for
// `DOWN_AFTER_MS`, so a picture moved about doesn't switch back and forth. A stream no relay reads takes its size at
// once, so a relay starts on the rendition it keeps (the moq CLI waits a moment for the first size).

/** How big a picture is drawn, in canvas pixels. */
export interface PictureSize {
  width: number;
  height: number;
}

/** How big a picture is drawn; `null` asks for the best rendition. */
export type DrawnSize = PictureSize | null;

/** How long a stream is drawn smaller before it is sent smaller. */
const DOWN_AFTER_MS = 10_000;

/** How often an idle event stream carries a comment, so a connection that has gone is noticed. */
const KEEPALIVE_MS = 15_000;

/** A smaller size waiting out `DOWN_AFTER_MS` before it is sent. */
interface Down {
  size: DrawnSize;
  timer: ReturnType<typeof setTimeout>;
}

/** One stream's size: what is sent, a smaller one waiting to be, and the relays reading it. */
interface Stream {
  sent: DrawnSize;
  down: Down | undefined;
  clients: Set<ServerResponse>;
}

/** The size each stream is drawn at, served to its relay as Server-Sent Events while the server listens. */
export class DrawnSizes {
  private readonly secret = randomBytes(18).toString('base64url');
  private readonly streams = new Map<string, Stream>();
  private server: Server | undefined = undefined;
  private keepalive: ReturnType<typeof setInterval> | undefined = undefined;

  /** Listen, if not yet listening. */
  async listen(): Promise<void> {
    if (this.server !== undefined) return;
    const server = createServer((request, response) => this.serve(request, response));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.keepalive = setInterval(() => this.ping(), KEEPALIVE_MS);
    this.keepalive.unref();
  }

  /** Where the stream's size is served. Only once listening. */
  url(streamId: string): string {
    if (this.server === undefined) throw new Error('The drawn sizes are not served yet');
    // SAFETY: a server listening on TCP has an address of its own.
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/${this.secret}/${encodeURIComponent(streamId)}`;
  }

  /**
   * The size each stream is drawn at now, by its id: `sizes` names every stream a show places, and any other stream is
   * sent the best. `undefined` when no show is followed: every stream is sent the best.
   */
  draw(sizes: ReadonlyMap<string, DrawnSize> | undefined): void {
    const ids = new Set([...this.streams.keys(), ...(sizes?.keys() ?? [])]);
    for (const id of ids) this.want(id, sizes?.get(id) ?? null);
  }

  /** Stop listening: the relays' event streams are cut, and reconnect to nothing until it listens again. */
  async close(): Promise<void> {
    const { server } = this;
    this.server = undefined;
    clearInterval(this.keepalive);
    for (const stream of this.streams.values()) clearTimeout(stream.down?.timer);
    this.streams.clear();
    if (server === undefined) return;
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }

  dispose(): void {
    void this.close();
  }

  /** The stream to be sent `size`: at once if it is larger in either dimension, else once it has stayed smaller. */
  private want(id: string, size: DrawnSize): void {
    const stream = this.stream(id);
    if (same(size, stream.sent)) {
      clearTimeout(stream.down?.timer);
      stream.down = undefined;
      return;
    }
    // Up at once; and with no relay reading it, at once either way, so the next one starts on it.
    if (!covers(stream.sent, size) || stream.clients.size === 0) {
      clearTimeout(stream.down?.timer);
      stream.down = undefined;
      this.send(stream, size);
      return;
    }
    // Smaller: the wait starts with the first smaller size, and a later one, smaller still, is what it ends with.
    if (stream.down !== undefined) {
      stream.down.size = size;
      return;
    }
    const timer = setTimeout(() => {
      const { down } = stream;
      stream.down = undefined;
      if (down !== undefined) this.send(stream, down.size);
    }, DOWN_AFTER_MS);
    timer.unref();
    stream.down = { size, timer };
  }

  private stream(id: string): Stream {
    let stream = this.streams.get(id);
    if (stream === undefined) {
      stream = { sent: null, down: undefined, clients: new Set() };
      this.streams.set(id, stream);
    }
    return stream;
  }

  private send(stream: Stream, size: DrawnSize): void {
    stream.sent = size;
    for (const client of stream.clients) client.write(event(size));
  }

  private ping(): void {
    for (const stream of this.streams.values()) for (const client of stream.clients) client.write(': keepalive\n\n');
  }

  /** A relay's request: the event stream of the stream it names. Anything else is refused. */
  private serve(request: IncomingMessage, response: ServerResponse): void {
    const prefix = `/${this.secret}/`;
    const id = request.url?.startsWith(prefix) ? decodeURIComponent(request.url.slice(prefix.length)) : undefined;
    if (id === undefined || id === '' || id.includes('/') || request.method !== 'GET') {
      response.writeHead(404).end();
      return;
    }
    const stream = this.stream(id);
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    response.write(`retry: 1000\n\n${event(stream.sent)}`);
    stream.clients.add(response);
    request.socket.once('close', () => stream.clients.delete(response));
  }
}

/** The size's `target` event. */
function event(size: DrawnSize): string {
  const data = size === null ? null : { width: Math.ceil(size.width), height: Math.ceil(size.height) };
  return `event: target\ndata: ${JSON.stringify(data)}\n\n`;
}

function same(a: DrawnSize, b: DrawnSize): boolean {
  if (a === null || b === null) return a === b;
  return Math.ceil(a.width) === Math.ceil(b.width) && Math.ceil(a.height) === Math.ceil(b.height);
}

/** Whether a picture sent for `sent` is at least as large as one for `size`: the best covers everything. */
function covers(sent: DrawnSize, size: DrawnSize): boolean {
  if (sent === null) return true;
  if (size === null) return false;
  return sent.width >= size.width && sent.height >= size.height;
}
