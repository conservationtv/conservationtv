import { createHash } from 'node:crypto';
import { connect as connectTcp, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { z } from 'zod';

// Asking a camera's RTSP server to describe a stream (`DESCRIBE`), which is all a probe needs: the camera answers with
// what it would send, without sending any of it, so nothing is encoded or pulled. And, less often, reading its clock
// off one of its streams (`readCameraClock`, below). Answers a challenge for credentials once, by Digest (which Axis
// cameras ask for) or Basic, with those in the URL.

const DEFAULT_PORT = 554;

/** What a camera said, or why it said nothing. */
export type Described = Answered | Unanswered;
interface Answered {
  ok: true;
  /** How long it took to answer, in seconds. */
  seconds: number;
}
interface Unanswered {
  ok: false;
  /** Why, in a few words: `connection refused`, `timed out`, `401 Unauthorized`. */
  reason: string;
}

/** One RTSP response's status, headers and body: a `DESCRIBE`'s body is its stream description (SDP). */
interface Response {
  status: number;
  text: string;
  headers: Map<string, string>;
  body: string;
}

/** A frame the server interleaves on the connection (`$`, RFC 2326 §10.12): its channel and payload. */
interface Interleaved {
  channel: number;
  payload: Buffer;
}

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex');
}

/** A challenge's parameters: `Digest realm="AXIS", nonce="…"` as `realm` and `nonce`. */
function challengeOf(header: string): Map<string, string> {
  const parameters = new Map<string, string>();
  for (const [, name, quoted, bare] of header.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/gu))
    if (name !== undefined) parameters.set(name.toLowerCase(), quoted ?? bare ?? '');
  return parameters;
}

/**
 * The `Authorization` a challenge asks for of a request (`method` and `uri`), with the URL's credentials; undefined for
 * a scheme that isn't known.
 */
function authorization(challenge: string, url: URL, method: string, uri: string): string | undefined {
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (/^basic/iu.test(challenge)) {
    const encoded = Buffer.from(`${username}:${password}`).toString('base64');
    return `Basic ${encoded}`;
  }
  if (!/^digest/iu.test(challenge)) return undefined;
  const parameters = challengeOf(challenge);
  const realm = parameters.get('realm') ?? '';
  const nonce = parameters.get('nonce') ?? '';
  const response = md5(`${md5(`${username}:${realm}:${password}`)}:${nonce}:${md5(`${method}:${uri}`)}`);
  return `Digest username="${username}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}"`;
}

/** A response's status line and headers, from everything before the blank line that ends them. */
function parseHead(head: string): Omit<Response, 'body'> | undefined {
  const [statusLine = '', ...lines] = head.split('\r\n');
  const [, status, text = ''] = /^RTSP\/\d\.\d (\d{3}) ?(.*)$/u.exec(statusLine) ?? [];
  if (status === undefined) return undefined;
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { status: Number(status), text, headers };
}

/** A message read off the connection: a response, or a frame interleaved with them once the stream plays. */
type Message = ResponseMessage | InterleavedMessage;
interface ResponseMessage {
  response: Response;
}
interface InterleavedMessage {
  interleaved: Interleaved;
}

/**
 * One RTSP connection's messages, read in order off its socket: responses (status line, headers and a body of their
 * `Content-Length`), and the frames interleaved between them once a stream plays over the connection.
 */
class Connection {
  private received = Buffer.alloc(0);
  private waiting: (() => void) | undefined;
  private failure: Error | undefined;

  constructor(private readonly socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.received = Buffer.concat([this.received, chunk]);
      this.wake();
    });
    socket.once('error', error => this.fail(error));
    socket.once('close', () => this.fail(new Error('connection closed')));
  }

  write(text: string): void {
    this.socket.write(text);
  }

  /** The next message, waiting for it to arrive whole. */
  async next(): Promise<Message> {
    for (;;) {
      const message = this.take();
      if (message !== undefined) return message;
      if (this.failure !== undefined) throw this.failure;
      await new Promise<void>(resolve => (this.waiting = resolve));
    }
  }

  /** The next response, passing over any frame interleaved before it. */
  async response(): Promise<Response> {
    for (;;) {
      const message = await this.next();
      if ('response' in message) return message.response;
    }
  }

  /** The next whole message in what has arrived, taken off it; none while it is not all there. */
  private take(): Message | undefined {
    const received = this.received;
    if (received.length === 0) return undefined;
    if (received[0] === 0x24) {
      if (received.length < 4) return undefined;
      const length = received.readUInt16BE(2);
      if (received.length < 4 + length) return undefined;
      const payload = received.subarray(4, 4 + length);
      this.received = received.subarray(4 + length);
      return { interleaved: { channel: received[1]!, payload } };
    }
    const end = received.indexOf('\r\n\r\n');
    if (end === -1) return undefined;
    const head = parseHead(received.subarray(0, end).toString('latin1'));
    if (head === undefined) throw new Error('not an RTSP server');
    const length = Number(head.headers.get('content-length') ?? 0);
    const bodyStart = end + 4;
    if (received.length < bodyStart + length) return undefined;
    const body = received.subarray(bodyStart, bodyStart + length).toString('utf8');
    this.received = received.subarray(bodyStart + length);
    return { response: { ...head, body } };
  }

  private fail(error: Error): void {
    if (this.failure === undefined) this.failure = error;
    this.wake();
  }

  private wake(): void {
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.();
  }
}

/** The headers a request carries beyond its method, URI and sequence number. */
type RequestHeaders = Record<string, string>;

/**
 * A request on the connection, and the response to it, answering a challenge for credentials once when the URL has
 * them: by Digest (which Axis cameras ask for) or Basic. A Digest answer is for the method and URI it is sent with.
 */
class Requests {
  private sequence = 0;
  private challenge: string | undefined;

  constructor(
    private readonly connection: Connection,
    private readonly target: URL
  ) {}

  async send(method: string, uri: string, headers: RequestHeaders = {}): Promise<Response> {
    // Asked again only when refused for credentials, the URL has some, and the server said how to give them.
    const response = await this.request(method, uri, headers);
    const challenge = response.headers.get('www-authenticate');
    if (response.status !== 401 || challenge === undefined || this.target.username === '') return response;
    this.challenge = challenge;
    return this.request(method, uri, headers);
  }

  private request(method: string, uri: string, headers: RequestHeaders): Promise<Response> {
    this.sequence += 1;
    const lines = [`${method} ${uri} RTSP/1.0`, `CSeq: ${this.sequence}`];
    for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
    const authorized = this.challenge && authorization(this.challenge, this.target, method, uri);
    if (authorized) lines.push(`Authorization: ${authorized}`);
    this.connection.write(`${lines.join('\r\n')}\r\n\r\n`);
    return this.connection.response();
  }
}

/** What a failed connection says of itself: Node's error code, when it is one of its own. */
const FailureSchema = z.object({ name: z.string(), message: z.string(), code: z.string().optional() });
type Failure = z.output<typeof FailureSchema>;

const FAILURE_REASONS = new Map([
  ['ECONNREFUSED', 'connection refused'],
  ['EHOSTUNREACH', 'no route to it'],
  ['ENETUNREACH', 'no route to it'],
  ['ENOTFOUND', 'its hostname does not resolve'],
  ['ECONNRESET', 'connection reset']
]);

/** Why a probe failed, in a few words. */
function reasonOf({ name, message, code }: Failure): string {
  if (name === 'AbortError' || name === 'TimeoutError') return 'timed out';
  return FAILURE_REASONS.get(code ?? '') ?? message;
}

/** A connection to the camera at `target`, by TLS for `rtsps:`, given up at `signal`. */
function connectTo(target: URL, signal: AbortSignal): Socket {
  const port = target.port === '' ? DEFAULT_PORT : Number(target.port);
  const options = { host: target.hostname, port, signal };
  return target.protocol === 'rtsps:' ? connectTls({ ...options, servername: target.hostname }) : connectTcp(options);
}

/** What the camera is asked for: the URL without its credentials, which go in the `Authorization` header. */
function requestUri(target: URL): string {
  return `${target.protocol}//${target.host}${target.pathname}${target.search}`;
}

/**
 * Why a request on a connection failed, in a few words: a timeout when `signal` gave up, which closes the socket;
 * otherwise what the failure (`failure`, when it is an error) said of itself, or what was thrown (`said`).
 */
function failureReason(signal: AbortSignal, failure: Failure | undefined, said: string): string {
  if (signal.aborted) return 'timed out';
  return failure === undefined ? said : reasonOf(failure);
}

/** A response other than `200 OK`, failing what asked for it with its status as the reason. */
function expectOk(response: Response): Response {
  if (response.status !== 200) throw new Error(`${response.status} ${response.text}`.trim());
  return response;
}

/**
 * Ask the camera at `url` (`rtsp://` or `rtsps://`, credentials included) to describe its stream, giving up at
 * `signal`. It is there when it answers with a description; anything else says why not.
 */
export async function describeStream(url: string, signal: AbortSignal): Promise<Described> {
  const target = new URL(url);
  const uri = requestUri(target);
  const startedAt = performance.now();
  const socket = connectTo(target, signal);
  try {
    const requests = new Requests(new Connection(socket), target);
    const response = await requests.send('DESCRIBE', uri, { Accept: 'application/sdp' });
    if (response.status !== 200) return { ok: false, reason: `${response.status} ${response.text}`.trim() };
    return { ok: true, seconds: (performance.now() - startedAt) / 1000 };
  } catch (error) {
    // Giving up closes the socket, which fails whatever read was waiting on it: that is the timeout, not its cause.
    return { ok: false, reason: failureReason(signal, FailureSchema.safeParse(error).data, String(error)) };
  } finally {
    socket.destroy();
  }
}

// A camera's clock, from its RTCP sender reports (RFC 3550 §6.4.1): each says what its NTP clock read as it sent the
// report. The agent reads the first off one of the camera's streams, played over the probe's own connection
// (interleaved, RFC 2326 §10.12), and compares it with its own clock as it arrived. The sound's stream is chosen where
// there is one, as the cheaper to be sent; the camera encodes nothing it would not for any other reader.

/** Seconds from the NTP epoch (1900) to the Unix epoch (1970). */
const NTP_UNIX_OFFSET_SECONDS = 2_208_988_800;

/** The RTCP packet type of a sender report. */
const SENDER_REPORT = 200;

/**
 * The NTP time of the first sender report in an RTCP compound packet, in Unix epoch milliseconds: none when it holds
 * none, or is not RTCP.
 */
export function senderReportTime(packet: Buffer): number | undefined {
  let offset = 0;
  while (offset + 4 <= packet.length) {
    const version = packet[offset]! >> 6;
    if (version !== 2) return undefined;
    const type = packet[offset + 1]!;
    const length = (packet.readUInt16BE(offset + 2) + 1) * 4;
    if (type === SENDER_REPORT && offset + 16 <= packet.length) {
      const seconds = packet.readUInt32BE(offset + 8);
      const fraction = packet.readUInt32BE(offset + 12);
      return (seconds - NTP_UNIX_OFFSET_SECONDS) * 1000 + (fraction / 2 ** 32) * 1000;
    }
    offset += length;
  }
  return undefined;
}

/** A media section of a stream description: its kind (`audio`, `video`) and its control URL (`a=control`). */
interface MediaSection {
  kind: string;
  control: string | undefined;
}

/** A stream description's media sections: each one's kind (`audio`, `video`) and its control URL (`a=control`). */
function mediaOf(sdp: string): MediaSection[] {
  const media: MediaSection[] = [];
  for (const line of sdp.split(/\r?\n/u)) {
    // An `m=` line starts a section; an `a=control:` line after it is that section's control URL.
    const kind = /^m=(\w+)/u.exec(line)?.[1];
    if (kind !== undefined) media.push({ kind, control: undefined });
    const control = /^a=control:(.+)$/u.exec(line.trim())?.[1];
    const last = media.at(-1);
    if (control !== undefined && last !== undefined) last.control = control;
  }
  return media;
}

/** A media section's control URL resolved against where the description came from (`Content-Base`, else the URL). */
function controlUri(control: string | undefined, base: string): string {
  if (control === undefined || control === '*') return base;
  if (/^rtsps?:\/\//iu.test(control)) return control;
  return `${base.endsWith('/') ? base : `${base}/`}${control}`;
}

/** What a camera's clock said, or why it said nothing. */
export type ClockRead = ClockReading | Unanswered;
interface ClockReading {
  ok: true;
  /** The camera's clock less the agent's as the report arrived, in milliseconds: positive when the camera's is ahead. */
  offsetMs: number;
}

/**
 * Play the camera's sound's stream over the connection, or its picture's without one, interleaved: its sender reports
 * come on channel 1. Throws when the camera refuses any step.
 */
async function play(requests: Requests, uri: string): Promise<void> {
  const described = expectOk(await requests.send('DESCRIBE', uri, { Accept: 'application/sdp' }));
  const media = mediaOf(described.body);
  const chosen = media.find(({ kind }) => kind === 'audio') ?? media.find(({ kind }) => kind === 'video');
  if (chosen === undefined) throw new Error('it describes no stream');
  const base = described.headers.get('content-base') ?? uri;
  const transport = 'RTP/AVP/TCP;unicast;interleaved=0-1';
  const setup = expectOk(await requests.send('SETUP', controlUri(chosen.control, base), { Transport: transport }));
  const session = setup.headers.get('session')?.split(';')[0];
  if (session === undefined) throw new Error('it gave no session');
  expectOk(await requests.send('PLAY', base, { Session: session, Range: 'npt=0.000-' }));
}

/** The first sender report on channel 1, and when it arrived by `now` (epoch milliseconds). */
async function firstSenderReport(connection: Connection, now: () => number): Promise<ClockReading> {
  for (;;) {
    // Only RTCP (channel 1) is looked at, and only a compound packet holding a sender report ends the wait.
    const message = await connection.next();
    if (!('interleaved' in message) || message.interleaved.channel !== 1) continue;
    const arrivedAt = now();
    const sent = senderReportTime(message.interleaved.payload);
    if (sent !== undefined) return { ok: true, offsetMs: sent - arrivedAt };
  }
}

/**
 * Read one RTCP sender report off a stream of the camera at `url`, giving up at `signal`, and compare its NTP time
 * with the agent's clock as it arrived. A camera that sends none in time says nothing of its clock. Closing the
 * connection, as it does once it has one, ends the session played over it.
 */
export async function readCameraClock(url: string, signal: AbortSignal, now = Date.now): Promise<ClockRead> {
  const target = new URL(url);
  const socket = connectTo(target, signal);
  try {
    const connection = new Connection(socket);
    await play(new Requests(connection, target), requestUri(target));
    return await firstSenderReport(connection, now);
  } catch (error) {
    return { ok: false, reason: failureReason(signal, FailureSchema.safeParse(error).data, String(error)) };
  } finally {
    socket.destroy();
  }
}
