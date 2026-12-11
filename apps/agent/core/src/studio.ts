import type { Client } from '@conservationtv/studio-sdk';
import { createStore } from '@conservationtv/store';
import { useRelayReach } from './relays.ts';
import type { Sizes } from './gateway/streams/sizes.ts';

/** The studio API, signed as the agent's device. The agent supplies it on start; runtimes read it with `useStudio()`. */
export const [withStudio, useStudio] = createStore<Client>('studio');

/**
 * The configuration as version 5 of `deviceConfiguration.get` returns it, which names cameras rather than URLs, serves
 * each exposure at one path, and says what to publish and where, but never by which protocol.
 */
export type NegotiatingConfiguration = Exclude<Awaited<ReturnType<Client['deviceConfiguration']['get']['v5']>>, Error>;

/** The `mediamtx` section as version 5 gives it. */
type NegotiatingMediamtx = NonNullable<NegotiatingConfiguration['mediamtx']>;

/** A publisher as version 5 gives it. */
type NegotiatingPublisher = NegotiatingMediamtx['publishers'][number];

/**
 * A `connect` ask as the agent works from it: version 5's, which the agent asks with every protocol it can send; or, as
 * versions before it gave it, with the one protocol it is to be published by.
 */
interface Asked {
  protocol?: string;
}

/** A publisher's `connect` ask, as the agent works from it. */
export type PublisherAsk = NegotiatingPublisher['connect'] & Asked;

/**
 * A publisher as the agent works from it: as version 5 gives it, but for its ask; from earlier versions, at a gateway
 * they don't name (`''`), and with credentials they say nothing of (`none`).
 */
export interface AgentPublisher extends Omit<NegotiatingPublisher, 'connect'> {
  connect: PublisherAsk;
  /**
   * The smaller pictures its delivery carries beside its source's own, by their shorter side, as version 6 names them
   * on its duty: none from earlier versions.
   */
  sizes?: number[];
  /** Who makes each of `sizes`, once the camera its picture comes from is known (system/configuration.ts). */
  made?: Sizes;
}

/** The `obs` section as version 5 gives it. */
type NegotiatingObs = NonNullable<NegotiatingConfiguration['obs']>;

/** A preview as version 5 gives it. */
type NegotiatingPreview = NegotiatingObs['previews'][number];

/** A preview's `connect` ask, as the agent works from it. */
export type PreviewAsk = NegotiatingPreview['connect'] & Asked;

/** A preview as the agent works from it: as version 5 gives it, but for its ask. */
export interface AgentPreview extends Omit<NegotiatingPreview, 'connect'> {
  connect: PreviewAsk;
}

/** The `obs` section as the agent works from it. */
export interface ObsSection extends Omit<NegotiatingObs, 'previews'> {
  previews: AgentPreview[];
}

/** Where a path is pulled from while it is read: a URL, credentials included, such as a camera's. */
export interface UrlSource {
  url: string;
}

/** Another path of the same MediaMTX, which a path is read from while it is read. */
export interface PathSource {
  path: string;
}

/**
 * A path as the gateway works from it: with the URL to pull, or another of its paths; or none, a pushed stream's
 * ingest, which its publisher pushes to, an encoder admitted by the stream's key whose digest is `keySha256`.
 */
export interface PulledPath extends Omit<NegotiatingMediamtx['paths'][number], 'source'> {
  source?: UrlSource | PathSource;
  keySha256?: string;
}

/** A camera to probe, as the probes work from it: the URL to ask for a stream description, credentials included. */
export interface UrlProbe {
  subjectId: string;
  url: string;
}

/** The `mediamtx` section the agent works from: as version 5 gives it, with URLs where it names cameras. */
export interface MediamtxSection extends Omit<NegotiatingMediamtx, 'paths' | 'probes' | 'publishers'> {
  paths: PulledPath[];
  probes: UrlProbe[];
  publishers: AgentPublisher[];
}

/** The `show` section as version 6 gives it: the show, and its layers shown now, bottom first. */
type LayeredShow = NonNullable<Exclude<Awaited<ReturnType<Client['deviceConfiguration']['get']['v6']>>, Error>['show']>;

/**
 * The `show` section the agent works from: the show, and from version 6 its layers, each a stream to stack in OBS.
 * Earlier versions name the show alone, which is its one layer.
 */
export interface ShowSection extends Omit<LayeredShow, 'layers'> {
  layers?: LayeredShow['layers'];
}

/**
 * What only version 3 and later say: the cameras to control, the chat to listen to, and the peers to serve; and who
 * signs each preview's tokens, as signed by no one before it. And the show, as any version says it.
 */
interface Reach extends Partial<Pick<NegotiatingConfiguration, 'cameras' | 'chat' | 'peers'>> {
  show?: ShowSection;
}

/**
 * The `relays` section as version 4 gives it: where to read the relays' stats, and the exposures the agent covers but
 * does not publish. Versions before 4 name only the stats, in their `mediamtx` section, and nothing to watch.
 */
export type RelaysSection = NonNullable<NegotiatingConfiguration['relays']>;

/**
 * The configuration the agent works from, whichever version the studio API serves: a section for each part of the
 * agent to run (system/configuration.ts), each turned into its keys' specs by that part (gateway/configuration.ts,
 * output/configuration.ts). Its `mediamtx` section is as version 5 gives it, with URLs: from version 3 the agent makes
 * them itself, from the cameras it is given. Its `obs` section is as version 5 gives it, and its `relays` as version 4
 * and later do. What earlier versions say of publishers and previews is brought up to version 5's, each keeping the
 * protocol they were told to publish by.
 */
export interface DeviceConfiguration extends Reach {
  mediamtx?: MediamtxSection;
  relays?: RelaysSection;
  obs?: ObsSection;
}

/** The configuration as version 4 returns it, which names a protocol for each publisher and preview. */
export type DeliveringConfiguration = Exclude<Awaited<ReturnType<Client['deviceConfiguration']['get']['v4']>>, Error>;

/**
 * How long before a credential the studio API hands out expires it is asked for again: several of the configuration's
 * intervals (system/configuration.ts), so one ask always catches it, with room for a failed ask to be tried again. A
 * MoQ credential is presented in band on the session it renews, so this need not cover a reconnect.
 */
const RENEW_BEFORE_MS = 3 * 60_000;

/** A credential the studio API hands out: valid until `expiresAt` when it says, for good when it doesn't. */
export interface Expiring {
  expiresAt?: string;
}

/** When a credential expires, in milliseconds since the epoch: never, when it doesn't say. */
export function expiryOf(credential: Expiring): number {
  if (credential.expiresAt === undefined) return Infinity;
  return Date.parse(credential.expiresAt);
}

/**
 * The credential kept in `leases` under `id`, or a new one from `ask`, kept from then on, when none is, it expires
 * within `RENEW_BEFORE_MS`, or a relay refused it as expired (`RelayReach.expired`). Throws the error `ask` returns,
 * keeping what was kept.
 */
export async function leased<Lease extends Expiring>(
  leases: Map<string, Lease>,
  id: string,
  ask: () => Promise<Lease | Error>
): Promise<Lease> {
  const kept = leases.get(id);
  const refused = useRelayReach().takeExpired(id);
  if (kept !== undefined && !refused && expiryOf(kept) - Date.now() >= RENEW_BEFORE_MS) return kept;
  const renewed = await ask();
  if (renewed instanceof Error) throw renewed;
  leases.set(id, renewed);
  return renewed;
}

/**
 * Forgets every lease in `leases` but those under `kept`: one for something the configuration no longer names would
 * otherwise be kept for good.
 */
export function keepLeases(leases: Map<string, unknown>, kept: Iterable<string>): void {
  const keep = new Set(kept);
  for (const id of leases.keys()) if (!keep.has(id)) leases.delete(id);
}

/** `url` carrying `token` as `?jwt=`, which relays and gateways read, as the studio API hands them out together. */
export function withToken(url: URL, token: string | undefined): string {
  if (token !== undefined) url.searchParams.set('jwt', token);
  return url.href;
}

/** Where a MoQ connection is dialled, as the studio API hands one out: the path on its relay, and what admits it. */
export interface MoqDial {
  path: string;
  token?: string;
  /** `path` for a relay that reads its token as the end of the URL's path; left out for one that reads `?jwt=`. */
  tokenIn?: 'path';
}

/** Where to dial a MoQ relay, and the token presented apart from the URL: at connect, then in band on renewal. */
export interface RelayDialing {
  /** The relay URL at the connection's path. */
  connect: string;
  /** Absent where the URL carries it (`tokenIn: 'path'`), or nothing admits it. */
  token?: string;
}

/**
 * Where to dial `relay` for a MoQ connection, and its token apart from the URL, which a renewal on the same relay then
 * leaves the same. A relay that reads its token as the last segment of the path (`tokenIn`, the Cloudflare gateway) has
 * it there, after the connection's own path, and a renewal there is a new URL.
 */
export function relayDial(relay: string, connection: MoqDial): RelayDialing {
  const url = new URL(connection.path, relay);
  if (connection.tokenIn !== 'path') {
    return connection.token === undefined ? { connect: url.href } : { connect: url.href, token: connection.token };
  }
  if (connection.token !== undefined) url.pathname = `${url.pathname.replace(/\/+$/u, '')}/${connection.token}`;
  return { connect: url.href };
}
