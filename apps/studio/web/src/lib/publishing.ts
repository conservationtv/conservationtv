import {
  cameraProfile,
  captureCamera,
  captureScreen,
  screenProfile,
  type BroadcastPipeline,
  type BroadcastProfile,
  type CaptureDevices
} from '@conservationtv/broadcast';
import type { Net, Signals } from '@moq/publish';

import { relayDial } from '@/lib/relay-url';

// Publishing from this browser (docs/shows.md, Going live): what it captures, whether it can send it, and sending it.
// Plain I/O, like src/lib/agent-connection.ts; the page decides when (src/components/go-live).
//
// What is sent is a broadcast pipeline (`@conservationtv/broadcast`): the source's profile (a camera's or a
// screen's: nothing for its person to choose), resolved against the encoders this device has, captured at the size
// it is sent, and encoded by Mediabunny as a ladder of sizes, each only while someone watches it. It goes by MoQ,
// straight to conservation.tv, where the browser can: that is asked at runtime (`publishProtocols`), never assumed,
// since Safari on an iPhone may have neither WebTransport nor a WebCodecs encoder. Going live by WebRTC (WHIP to a
// gateway) is not offered for now: a WebRTC reader picks no size, and the gateway drops its sound.

export type { CaptureDevices } from '@conservationtv/broadcast';

/** What is captured: a camera (and its microphone), or a screen, window or tab. */
export type CaptureSource = 'camera' | 'screen';

/** The profile a source is sent by: a camera's or a screen's. */
export function profileFor(source: CaptureSource): BroadcastProfile {
  return source === 'screen' ? screenProfile() : cameraProfile();
}

/**
 * Capture from a camera and its microphone, or a screen with any sound it shares, as its profile asks: its largest
 * size and rate, and sound untouched by voice processing. Asks for permission.
 */
export async function capture(source: CaptureSource, devices: CaptureDevices): Promise<MediaStream> {
  const profile = profileFor(source);
  return source === 'screen' ? captureScreen(profile) : captureCamera(profile, devices);
}

/** Whether this browser can share a screen: no phone browser can. */
export function canShareScreen(): boolean {
  return 'mediaDevices' in navigator && 'getDisplayMedia' in navigator.mediaDevices;
}

/** The cameras and microphones there are; named once permission has been given. */
export async function captureDevices(): Promise<MediaDeviceInfo[]> {
  if (!('mediaDevices' in navigator)) return [];
  return navigator.mediaDevices.enumerateDevices();
}

/** Stop everything a capture holds, so the camera's light goes off. */
export function release(media: MediaStream | undefined): void {
  for (const track of media?.getTracks() ?? []) track.stop();
}

/** Which kind of device this is, for the stream its person goes live on from it: "Ada's phone", "Ada's computer". */
export function personalDevice(): 'phone' | 'computer' {
  const { userAgent, maxTouchPoints } = navigator;
  // iPadOS says it is a Mac, but a Mac has no touch screen.
  const tablet = /Macintosh/u.test(userAgent) && maxTouchPoints > 1;
  return tablet || /Android|iPhone|iPad|iPod|Mobile/u.test(userAgent) ? 'phone' : 'computer';
}

/**
 * The protocols this browser can publish by: MoQ where it can encode with WebCodecs (over WebTransport, or a
 * WebSocket where it has none), and none where it cannot.
 */
export async function publishProtocols(): Promise<string[]> {
  return (await moqSupport()) === 'none' ? [] : ['moq'];
}

/** How well `@moq/publish` works here: `full` with WebTransport, `partial` over a WebSocket, `none` without encoders. */
async function moqSupport(): Promise<'full' | 'partial' | 'none'> {
  try {
    // Each of encoding, capturing and sound is needed; then WebTransport decides between full and partial. The
    // support module itself failing to load (an old browser) is no support.
    const { isSupported } = await import('@moq/publish/support');
    const support = await isSupported();
    const codecs = support.video.encoding;
    const encodes =
      codecs !== undefined && Object.values(codecs).some(codec => codec.software || codec.hardware === true);
    const captures = support.video.capture !== 'none' && support.audio.capture;
    const sounds = support.audio.encoding.opus !== 'none' || support.audio.encoding.aac;
    if (!encodes || !captures || !sounds) return 'none';
    return support.webtransport === 'full' ? 'full' : 'partial';
  } catch {
    return 'none';
  }
}

/** Where a session is: dialling, sending, or cut off and trying again. */
export type SessionState = 'connecting' | 'live' | 'lost';

/** What a session reports as it goes. */
export interface SessionEvents {
  onState: (state: SessionState, detail?: string) => void;
}

/** A session sending a capture: told of a renewed credential, and closed when it is done. */
export interface PublishSession {
  /** Hand over a renewed credential, for the connection's next dial. */
  renew: (connection: PublishConnection) => void;
  close: () => void;
}

/** Where to publish over MoQ: the relay, the path on it the token is scoped to, and the broadcast under it. */
export interface MoqTarget {
  protocol: 'moq';
  relay: string;
  path: string;
  broadcast: string;
  token?: string;
  /** `path` for a relay that reads its token as the end of the URL's path; left out for one that reads `?jwt=`. */
  tokenIn?: 'path';
  /** The other relays that admit the token, in the order to try them: the first is held as a standby. */
  fallbacks?: string[];
}

/** Where to publish by URL (a WHIP endpoint, and its bearer token): what the API may answer, never asked for here. */
export interface UrlTarget {
  protocol: string;
  url: string;
  token?: string;
}

/** A publishing connection as the API gives one. */
export type PublishConnection = MoqTarget | UrlTarget;

/** The price of the link to the relay a session was placed on: every relay routes through it while it stands. */
const PRIMARY_COST = 1n;
/** The price of the standby link: taken only once the primary's route is gone. */
const STANDBY_COST = 100n;

/**
 * Publish a pipeline over MoQ as the broadcast readers watch: its renditions (the capture's picture, and a smaller one
 * beside it for small slots), each encoded only while someone watches it and limited to its share of the connection,
 * and its sound. The connection redials by itself when it drops, for as long as the session lasts, with whatever
 * credential it was last handed.
 *
 * The broadcast is published from an origin of its own, to the relay it was placed on and, where the credential names
 * another, to that one too, priced high: one publisher on two relays (moq-lite-07). Every relay routes through the
 * cheap link while it stands and resumes from the dear one, from the first frame it lacks, the moment it goes, so a
 * relay dying costs viewers well under a second rather than a redial. The standby carries nothing while the primary's
 * route wins: a relay pulls a track only while someone downstream wants it, and prefers the cheaper route. A
 * credential that names no other relay at first may on a renewal: the standby is dialed then. A relay that reads its
 * token from the URL's path is published to alone.
 */
export async function publishMoq(
  pipeline: BroadcastPipeline,
  target: MoqTarget,
  events: SessionEvents
): Promise<PublishSession> {
  const [Publish, { moqSink }] = await Promise.all([import('@moq/publish'), import('@conservationtv/broadcast/moq')]);
  // Retry for as long as the session lasts: a phone between networks comes back. (`null` is unlimited; zero would
  // give up at the first failure.)
  const backoff: Net.Connection.Backoff = { timeout: null };
  const dial = relayDial(target);
  const tokens = new Publish.Signals.Signal<readonly string[]>(dial.tokens);
  const origin = new Publish.Net.Origin.Producer();
  const link = (url: URL, cost: bigint) =>
    new Publish.Net.Connection({ url, tokens, enabled: true, backoff, publish: origin.consume(), cost });
  const connection = link(dial.url, PRIMARY_COST);
  // The standby link, once a credential names another relay: at the start, or on a later renewal of one that did not.
  const standby = new Publish.Signals.Signal<Net.Connection | undefined>(undefined);
  const watching = new Publish.Signals.Effect();
  // It reports on itself (`stats`): a track its catalog names, of what it sent and the placed link's round trip and
  // counters, read back through the relay by the agent covering it, which judges the uplink by it. A browser exposes no
  // WebTransport loss or sent bytes, so that is graded on its round trip alone.
  const broadcast = new Publish.Broadcast({
    origin,
    enabled: true,
    name: Publish.Net.Path.from(target.broadcast),
    stats: true,
    probe: connection.probe,
    sample: connection.sample
  });
  // Each rendition's share is of the link carrying it: the placed one's while it is up, the standby's once it is not.
  const bandwidth = watching.computed(effect => {
    const placed = effect.get(connection.allocator);
    const other = effect.get(standby);
    return placed ?? (other === undefined ? undefined : effect.get(other.allocator));
  });
  const disconnect = pipeline.connect(moqSink(broadcast, { bandwidth }));
  watching.run(effect => reportStatus(effect, connection, effect.get(standby), events));
  // A renewed credential for the same URL is presented in band on the live session (and carried by the next dial),
  // so the broadcast stays announced. A new URL (placed on another relay once the session had gone, or a relay that
  // reads its token from the URL) waits for its link to be down: dialing it at once would drop that link's route.
  // Once down (dropped, between retries, or refused for a credential that has since expired) it is dialed straight
  // away; a link a refusal stopped is restarted with the renewed credential.
  const primaryMoves = movesWhenDown(Publish.Signals, watching, connection);
  const standBy = lazyLink({
    open: url => {
      const opened = link(url, STANDBY_COST);
      standby.set(opened);
      return opened;
    },
    follow: opened => movesWhenDown(Publish.Signals, watching, opened)
  });
  standBy(standbyOf(target));
  return {
    // Tokens are handed over at once; a new URL waits for its link to be down; the same URL, stopped by a refusal, is
    // dialed again with them.
    renew: next => {
      if (next.protocol !== 'moq' || !('relay' in next)) return;
      const dialed = relayDial(next);
      tokens.set(dialed.tokens);
      primaryMoves(dialed.url);
      standBy(standbyOf(next));
    },
    close: () => {
      watching.close();
      disconnect();
      broadcast.close();
      connection.close();
      standby.peek()?.close();
      origin.close();
    }
  };
}

/** How a link is opened to a URL, and then moved to the URLs it is handed later. */
export interface LinkOpener<Link> {
  open: (url: URL) => Link;
  /** What to call with each URL a renewal names after the link is open. */
  follow: (link: Link) => (url: URL) => void;
}

/**
 * A link opened the first time it is handed a URL, and moved after that (`follow`) to each URL it is handed: the
 * standby, dialed whenever a credential first names another relay, at the start or on a later renewal.
 */
export function lazyLink<Link>(opener: LinkOpener<Link>): (url: URL | undefined) => void {
  let moves: ((url: URL) => void) | undefined = undefined;
  return url => {
    if (url === undefined) return;
    if (moves !== undefined) return moves(url);
    moves = opener.follow(opener.open(url));
  };
}

/** The standby relay's URL for `target`: its first fallback, unless the relay reads its token from the URL's path. */
function standbyOf(target: MoqTarget): URL | undefined {
  const [fallback] = (target.fallbacks ?? []).filter(relay => relay !== target.relay);
  if (fallback === undefined || target.tokenIn === 'path') return undefined;
  return relayDial({ ...target, relay: fallback }).url;
}

/**
 * Moves `connection` to a URL it is handed once it is down, at once if it is; and dials the same URL again, with the
 * credential it now holds, if a refusal stopped it.
 */
function movesWhenDown(signals: typeof Signals, watching: Signals.Effect, connection: Net.Connection) {
  const renewed = new signals.Signal<URL | undefined>(undefined);
  watching.run(effect => {
    const next = effect.get(renewed);
    if (next === undefined || effect.get(connection.status) === 'connected') return;
    renewed.set(undefined);
    connection.url.set(next);
  });
  return (url: URL) => {
    if (url.href !== connection.url.peek()?.href) renewed.set(url);
    else if (connection.error.peek() !== undefined) {
      connection.enabled.set(false);
      connection.enabled.set(true);
    }
  };
}

/**
 * The links' status as the session's state: either connected is live, since the broadcast is announced while it is;
 * otherwise the placed link's.
 */
function reportStatus(
  effect: Signals.Effect,
  connection: Net.Connection,
  standby: Net.Connection | undefined,
  events: SessionEvents
) {
  const status = effect.get(connection.status);
  const error = effect.get(connection.error);
  const standing = standby === undefined ? undefined : effect.get(standby.status);
  if (status === 'connected' || standing === 'connected') events.onState('live');
  else if (status === 'connecting') events.onState('connecting');
  else events.onState('lost', error?.message);
}
