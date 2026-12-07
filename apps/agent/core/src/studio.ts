import type { Client } from '@conservationtv/studio-sdk';
import { createStore } from '@conservationtv/store';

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

interface Asked {
  protocol?: string;
}

export type PublisherAsk = NegotiatingPublisher['connect'] & Asked;

export interface AgentPublisher extends Omit<NegotiatingPublisher, 'connect'> {
  connect: PublisherAsk;
}

type NegotiatingObs = NonNullable<NegotiatingConfiguration['obs']>;

type NegotiatingPreview = NegotiatingObs['previews'][number];

export type PreviewAsk = NegotiatingPreview['connect'] & Asked;

export interface AgentPreview extends Omit<NegotiatingPreview, 'connect'> {
  connect: PreviewAsk;
}

export interface ObsSection extends Omit<NegotiatingObs, 'previews'> {
  previews: AgentPreview[];
}

export interface UrlSource {
  url: string;
}

export interface PathSource {
  path: string;
}

export interface PulledPath extends Omit<NegotiatingMediamtx['paths'][number], 'source'> {
  source?: UrlSource | PathSource;
  keySha256?: string;
}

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

/**
 * What only version 3 and later say: the cameras to control, the chat to listen to, and the peers to serve; and who
 * signs each preview's tokens, as signed by no one before it.
 */
type Reach = Partial<Pick<NegotiatingConfiguration, 'cameras' | 'chat' | 'peers'>> &
  Pick<NegotiatingConfiguration, 'show'>;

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

export type DeliveringConfiguration = Exclude<Awaited<ReturnType<Client['deviceConfiguration']['get']['v4']>>, Error>;

const RENEW_BEFORE_MS = 10 * 60_000;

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
 * The credential kept in `leases` under `id`, or a new one from `ask`, kept from then on, when none is or it expires
 * within `RENEW_BEFORE_MS`. Throws the error `ask` returns, keeping what was kept.
 */
export async function leased<Lease extends Expiring>(
  leases: Map<string, Lease>,
  id: string,
  ask: () => Promise<Lease | Error>
): Promise<Lease> {
  const kept = leases.get(id);
  if (kept !== undefined && expiryOf(kept) - Date.now() >= RENEW_BEFORE_MS) return kept;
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

/**
 * The URL to dial `relay` at for a MoQ connection, carrying its token as the relay reads it: as `?jwt=`, or, for a
 * relay that says so (`tokenIn`), as the last segment of the path, after the connection's own.
 */
export function relayUrl(relay: string, connection: MoqDial): string {
  const url = new URL(connection.path, relay);
  if (connection.tokenIn !== 'path') return withToken(url, connection.token);
  if (connection.token !== undefined) url.pathname = `${url.pathname.replace(/\/+$/u, '')}/${connection.token}`;
  return url.href;
}
