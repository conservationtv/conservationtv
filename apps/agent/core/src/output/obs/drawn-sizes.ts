import type { MoqSockets, PushSocket, RenditionSelection } from '../../gateway/streams/sockets.ts';

// How big each stream OBS plays is drawn, told to the relay playing it by MoQ (relay.ts), so that it sends the
// rendition that suits: `moq export rtmp --rendition-selection-socket <path>` follows the size it is sent there and
// switches renditions mid-stream, at a keyframe, so OBS's input never reconnects (CONSERVATIONTV.md in
// conservationtv/moq).
//
// The agent sends each stream's size on a socket of the stream's own (gateway/streams/sockets.ts), which only a
// client with the host's secret is admitted to: one line each, `{"width":W,"height":H}` in the show's canvas pixels,
// or `null` for the best rendition, which is what a stream no show places gets. A client is sent the latest size as it
// is admitted. The socket's path is the same for as long as the host runs, so a relay's arguments, and so its process,
// never change with the size.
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

/** A smaller size waiting out `DOWN_AFTER_MS` before it is sent. */
interface Down {
  size: DrawnSize;
  timer: ReturnType<typeof setTimeout>;
}

/** One stream's size: what is sent, a smaller one waiting to be, and the socket the relays reading it are sent it on. */
interface Stream {
  sent: DrawnSize;
  down: Down | undefined;
  socket: PushSocket<RenditionSelection>;
}

/** The size each stream is drawn at, sent to its relay on the stream's rendition selection socket. */
export class DrawnSizes {
  private readonly streams = new Map<string, Stream>();

  constructor(private readonly sockets: MoqSockets) {}

  /** Where the stream's size is sent: its rendition selection socket, hosted from now on. */
  path(streamId: string): string {
    return this.stream(streamId).socket.path;
  }

  /**
   * The size each stream is drawn at now, by its id: `sizes` names every stream a show places, and any other stream is
   * sent the best. `undefined` when no show is followed: every stream is sent the best.
   */
  draw(sizes: ReadonlyMap<string, DrawnSize> | undefined): void {
    const ids = new Set([...this.streams.keys(), ...(sizes?.keys() ?? [])]);
    for (const id of ids) this.want(id, sizes?.get(id) ?? null);
  }

  /** Stop sending: every stream's socket is closed, its relays let go of, and the sizes forgotten. */
  async close(): Promise<void> {
    const ids = [...this.streams.keys()];
    for (const stream of this.streams.values()) clearTimeout(stream.down?.timer);
    this.streams.clear();
    await Promise.all(ids.map(id => this.sockets.close('rendition-selection', id)));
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
    if (!covers(stream.sent, size) || stream.socket.readers === 0) {
      clearTimeout(stream.down?.timer);
      stream.down = undefined;
      send(stream, size);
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
      if (down !== undefined) send(stream, down.size);
    }, DOWN_AFTER_MS);
    timer.unref();
    stream.down = { size, timer };
  }

  private stream(id: string): Stream {
    let stream = this.streams.get(id);
    if (stream === undefined) {
      const socket = this.sockets.renditionSelection(id);
      stream = { sent: null, down: undefined, socket };
      socket.set(selection(null));
      this.streams.set(id, stream);
    }
    return stream;
  }
}

/** Send the stream `size` from now on. */
function send(stream: Stream, size: DrawnSize): void {
  stream.sent = size;
  stream.socket.set(selection(size));
}

/** The size as a line of the socket carries it: whole pixels, rounded up. */
function selection(size: DrawnSize): RenditionSelection {
  return size === null ? null : { width: Math.ceil(size.width), height: Math.ceil(size.height) };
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
