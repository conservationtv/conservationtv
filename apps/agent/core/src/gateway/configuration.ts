import { isUrlProtocol } from '@conservationtv/protocols';
import type { Client } from '@conservationtv/studio-sdk';
import { getLogger } from '@logtape/logtape';
import { PUBLISH_PROTOCOLS } from '../binaries/mediamtx.ts';
import { sourceBroadcast } from '../binaries/moq.ts';
import { pushDestination, type PushDestination } from '../mediamtx/push.ts';
import { REPORT_INTERVAL_MS } from '../reporting/sampler.ts';
import { relayOf, useRelayReach } from '../relays.ts';
import { type AgentPublisher, type DeviceConfiguration, keepLeases, leased, relayDial } from '../studio.ts';
import type { MetricsSpec } from './metrics/runtime.ts';
import type { RelayStatsSource, RelayTrafficSpec, WatchedBroadcast } from './relay-traffic/runtime.ts';
import { forwardPath } from './streams/builders/forwards.ts';
import type { MediamtxForward, MoqPublisher } from './streams/config.ts';
import { peerDialing } from './streams/peers.ts';
import { useMediamtxClient } from './streams/control.ts';
import type { StreamsSpec } from './streams/runtime.ts';

// The gateway's keys, from the configuration's `mediamtx` and `relays` sections (system/configuration.ts):
//
//   streams       the gateway it runs, whose endpoints it registers while it serves, the paths it names, as they are,
//                 the certificate it names for the gateway's hostname, and each publisher it names, with where to
//                 publish from `organisations.streams.exposures.connect`, asked with every protocol the agent can send
//                 (`PUBLISH_PROTOCOLS`): a MoQ publisher, run by the moq CLI, for `moq`, and for any protocol by URL a
//                 forward, pushed by MediaMTX itself (`forwards`);
//   metrics       what each path delivers, a forward's path for its exposure;
//   relayTraffic  from `relays`: where to read the relays' stats of what they carry from
//                 `organisations.gateways.stats.connect`, each exposure the agent covers by the path its broadcast is
//                 at, without the URL or its token, each it covers but does not publish, to watch on the relay, and
//                 each it covers on a relay that answers with a stats page, with the page to poll.
//
// The studio API has every exposure of the organisation on such a relay covered by exactly one agent: the one that
// publishes it, otherwise one it picks (docs/shows.md, Health and stats without an agent). An agent that runs no
// gateway may have `relays` alone.
//
// A publisher reads its path on this machine, which needs no token (streams/auth.ts), and publishes it to the relay
// with credentials from `organisations.streams.exposures.connect`; a watched exposure is read with a read credential
// from it, for its catalog alone. Those, and the stats', are kept until shortly before they expire, or until a relay
// refuses one as expired. Each names its relay URL and its token apart: a renewal on the same relay changes only the
// token, which every connection presents in band on its live session (moq-lite-07 AUTH), the publishers' moq CLIs
// given it on their relays socket (streams/sockets.ts). Leases for what the configuration no longer names are
// forgotten with each pass.
//
// A MoQ connection names the relay it is placed on and the others that admit its token. The specs name whichever of
// them answers now (relays.ts): a publisher, a watch or the stats' reader is started again at the next when the one it
// dials goes down, and stays there until its credential is renewed.
//
// Where to push an exposure may last until it is replaced (no `expiresAt`), as a gateway's own stream key does. It is
// kept until the configuration names another gateway for the exposure, or says its credentials changed (the
// publisher's `credentials` revision), or until the push fails: when MediaMTX says its forward is in error, where to
// push is asked for again, at once the first time and then less and less often while it keeps failing. The agent
// times no lease out itself.

const logger = getLogger(['agent', 'studio']);

/** The configuration's `mediamtx` section. */
type MediamtxSection = NonNullable<DeviceConfiguration['mediamtx']>;

/** The configuration's `relays` section. */
type RelaysSection = NonNullable<DeviceConfiguration['relays']>;

/** The gateway's keys' specs, from the `mediamtx` section. */
export interface GatewaySpecs {
  streams: StreamsSpec;
  metrics: MetricsSpec;
}

/** The connection details `connect` returns, whichever protocol. */
type Connection = Exclude<Awaited<ReturnType<Client['organisations']['streams']['exposures']['connect']['v3']>>, Error>;

/** What a lease to publish was asked for: the gateway, and the revision of what admits the exposure. */
interface AskedFor {
  gatewayId: string;
  credentials: string;
}

/** Where to publish an exposure, kept with what it was asked for. */
export type PublishLease = Connection & AskedFor;

/** A push that keeps failing: how many times in a row, and when where to push is asked for again. */
interface PushRetry {
  failures: number;
  retryAt: number;
}

/** Where `stats.connect` says to read a gateway's traffic stats. */
type StatsConnection = Exclude<
  Awaited<ReturnType<Client['organisations']['gateways']['stats']['connect']['v2']>>,
  Error
>;

/**
 * The credentials kept between asks, each until shortly before it expires: from `connect`, to publish each exposure,
 * and to watch each the agent covers but does not publish, by its ID; and from `stats.connect`, to read each gateway's
 * stats, by the gateway's ID.
 */
export interface GatewayLeases {
  publish: Map<string, PublishLease>;
  /** Each exposure whose push is failing, by its ID. */
  retries: Map<string, PushRetry>;
  watch: Map<string, Connection>;
  stats: Map<string, StatsConnection>;
}

/**
 * The `streams` and `metrics` specs of the `mediamtx` section: its paths as they are, each publisher with where to
 * publish from `connect`, and the metrics of each path about what it delivers.
 */
export async function gatewaySpecs(
  mediamtx: MediamtxSection,
  studio: Client,
  leases: GatewayLeases
): Promise<GatewaySpecs> {
  const named = mediamtx.publishers.map(({ connect }) => connect.exposureId);
  keepLeases(leases.publish, named);
  keepLeases(leases.retries, named);
  const publishers: MoqPublisher[] = [];
  const forwards: MediamtxForward[] = [];
  for (const publisher of mediamtx.publishers) {
    const { exposureId, path } = publisher;
    // One whose credentials cannot be had is left out, and tried again next time.
    try {
      await forgetFailedPush(leases, exposureId);
      const connection = await publishLease(studio, leases.publish, publisher);
      const { made } = publisher;
      if ('relay' in connection)
        publishers.push({ exposureId, path, ...moqTarget(connection), ...(made && { sizes: made }) });
      else forwards.push({ exposureId, path, ...pushTarget(exposureId, connection) });
      // A path carries one picture: its sizes are only a MoQ broadcast's (the studio API refuses them elsewhere).
      if (!('relay' in connection) && made !== undefined) {
        logger.warn('Exposure {exposureId} is pushed by {protocol}, which carries none of its sizes', {
          exposureId,
          protocol: connection.protocol
        });
      }
    } catch (error) {
      logger.error('Publisher {exposureId} is unavailable: {error}', { exposureId, error });
    }
  }
  const { gatewayId, auth, tls, paths } = mediamtx;
  const previews = mediamtx.previews ?? [];
  const streams: StreamsSpec = { gatewayId, paths, previews, auth, tls, publishers, forwards };
  // A forward's own path is its exposure's, so whether it is pulling what it pushes is reported about the exposure.
  const forwarded = forwards.map(({ exposureId }) => ({ name: forwardPath(exposureId), exposureId }));
  const attributions = [...paths.map(({ name, exposureId }) => ({ name, exposureId })), ...forwarded];
  const metrics: MetricsSpec = { intervalMs: REPORT_INTERVAL_MS, paths: attributions };
  return { streams, metrics };
}

/** How long after a push failed where to push it is asked for again, after the first time: doubling to a cap. */
const PUSH_RETRY_MS = 30_000;
const PUSH_RETRY_CAP_MS = 10 * 60_000;

/** How long MediaMTX may take to say how a forward is doing. */
const FORWARD_STATE_TIMEOUT_MS = 2_000;

/** How the exposure's forward is doing, as MediaMTX says: none while it has no forward, or does not answer. */
async function forwardState(exposureId: string): Promise<string | undefined> {
  const api = useMediamtxClient();
  const signal = AbortSignal.timeout(FORWARD_STATE_TIMEOUT_MS);
  const answer = await api.pathsForwardDestsList({ path: forwardPath(exposureId) }, { signal }).catch(() => undefined);
  const items = answer?.data?.items ?? [];
  if (items.some(item => item.state === 'error')) return 'error';
  return items[0]?.state;
}

/**
 * Forgets where the exposure is pushed to when MediaMTX says its forward is in error, so it is asked for again: at
 * once the first time, then after a wait that doubles while it keeps failing. A forward that is forwarding has
 * recovered. Only for a push: a MoQ publisher is the moq CLI's, which MediaMTX restarts itself.
 */
async function forgetFailedPush(leases: GatewayLeases, exposureId: string): Promise<void> {
  const kept = leases.publish.get(exposureId);
  if (kept === undefined || 'relay' in kept) return;
  const state = await forwardState(exposureId);
  if (state === 'forwarding') leases.retries.delete(exposureId);
  if (state !== 'error') return;
  const now = Date.now();
  const retry = leases.retries.get(exposureId);
  if (retry !== undefined && now < retry.retryAt) return;
  const failures = (retry?.failures ?? 0) + 1;
  const wait = Math.min(PUSH_RETRY_MS * 2 ** (failures - 1), PUSH_RETRY_CAP_MS);
  leases.retries.set(exposureId, { failures, retryAt: now + wait });
  leases.publish.delete(exposureId);
  logger.warn('Pushing {exposureId} failed, so where to push it is asked for again', { exposureId, failures });
}

/**
 * The `relayTraffic` key's spec, of the `relays` section: the relays' stats to read, from `stats.connect`; each
 * exposure the agent covers by the path its broadcast is beneath on the relay, of those it publishes (`publishers`,
 * the `streams` spec's) and those it watches; each it watches, with where to read it from `connect`; and each it
 * covers on a relay that answers with a stats page, with the page, as the section gives it. Absent
 * without a section, or with nothing to read. With stats but no exposures, as when none's credentials could be had
 * this time, the relays are still followed: finalising would drop what is pending and the counters the next rates are
 * measured from, for exposures that are back with the next ask.
 */
export async function relayTrafficSpec(
  relays: RelaysSection | undefined,
  publishers: MoqPublisher[],
  studio: Client,
  leases: GatewayLeases
): Promise<RelayTrafficSpec | undefined> {
  keepRelayLeases(relays, leases);
  if (relays === undefined) return undefined;
  const sources: RelayStatsSource[] = [];
  for (const ask of relays.stats) {
    // A gateway whose stats cannot be read is left out, and tried again next time: publishing goes on regardless.
    try {
      sources.push(await statsTarget(studio, leases.stats, ask));
    } catch (error) {
      logger.error('The stats of gateway {gatewayId} are unavailable: {error}', { gatewayId: ask.gatewayId, error });
    }
  }
  const watched: WatchedBroadcast[] = [];
  for (const { exposureId, connect: ask } of relays.watched) {
    // One whose credentials cannot be had is left out, and tried again next time.
    try {
      watched.push({ exposureId, ...(await watchTarget(studio, leases.watch, ask)) });
    } catch (error) {
      logger.error('Watching {exposureId} on the relay is unavailable: {error}', { exposureId, error });
    }
  }
  // A page in a format this agent does not read is left out: nothing is reported about its exposure.
  const read = (relays.pages ?? []).filter(page => page.format === PAGE_FORMAT);
  const pages = read.map(({ exposureId, url }) => ({ exposureId, url }));
  if (sources.length === 0 && watched.length === 0 && pages.length === 0) return undefined;
  const covered = [...publishers, ...watched];
  const exposures = covered.map(({ exposureId, connect }) => ({ exposureId, prefix: `${pathOf(connect)}/` }));
  return { sources, exposures, watched, pages };
}

/** The stats page format the agent reads: an SRT Live Server's (relay-traffic/pages.ts). */
const PAGE_FORMAT = 'srt-live-server';

/** Forgets the stats and watch leases of what the `relays` section, if any, no longer names. */
function keepRelayLeases(relays: RelaysSection | undefined, leases: GatewayLeases): void {
  const stats = relays?.stats ?? [];
  const watched = relays?.watched ?? [];
  keepLeases(
    leases.stats,
    stats.map(({ gatewayId }) => gatewayId)
  );
  keepLeases(
    leases.watch,
    watched.map(({ connect }) => connect.exposureId)
  );
}

/**
 * The path a URL is dialed at, without its slashes: where a publisher's broadcast is on the relay. For a relay that
 * reads its token as the path, that is the token: such a relay publishes no stats, so nothing is matched against it.
 */
function pathOf(url: string): string {
  const { pathname } = new URL(url);
  return pathname.replace(/^\/+/, '').replace(/\/+$/, '');
}

/** The `connect` ask the configuration gives for where to watch an exposure the agent covers but does not publish. */
type WatchConnect = RelaysSection['watched'][number]['connect'];

/**
 * Where to read the exposure's catalog back through the relay: the relay URL to dial at its path, its read token
 * apart (`relayDial`), and the broadcast under it, from the lease `connect` gives; throws if it refuses, or the exposure is
 * not read by MoQ.
 */
async function watchTarget(studio: Client, connections: GatewayLeases['watch'], ask: WatchConnect) {
  const connect = studio.organisations.streams.exposures.connect;
  const connection = await leased(connections, ask.exposureId, () => connect.v2(ask));
  if (!('relay' in connection)) throw new Error(`Exposure ${ask.exposureId} is not read by MoQ`);
  // A delivery with made sizes is read from `moq transcode`'s broadcast beside its publisher's: the check is of the
  // publisher's, whose catalog names its report.
  return { ...relayDial(relayOf(connection), connection), broadcast: sourceBroadcast(connection.broadcast) };
}

/**
 * Where to publish the exposure, from the lease `connect` gives (studio.ts): asked with every protocol the agent can
 * send (`PUBLISH_PROTOCOLS`), or, as an API from before version 5 says, the one it was told. A lease for another gateway,
 * or from before the stream's credentials changed, is no use now. Throws if the API refuses.
 */
async function publishLease(studio: Client, leases: GatewayLeases['publish'], publisher: AgentPublisher) {
  const { exposureId, gatewayId, credentials, connect: ask } = publisher;
  const kept = leases.get(exposureId);
  if (kept !== undefined && (kept.gatewayId !== gatewayId || kept.credentials !== credentials))
    leases.delete(exposureId);
  return leased(leases, exposureId, async (): Promise<PublishLease | Error> => {
    const answer = await askPublish(studio, ask);
    return answer instanceof Error ? answer : { ...answer, gatewayId, credentials };
  });
}

/**
 * `connect`, at version 3 by the protocols the agent can send, where the API serves it; otherwise by the protocol the
 * configuration named, MoQ, at version 2, or version 1 for an API from before an exposure stopped naming its
 * renditions, which answers the same but for those.
 */
function askPublish(studio: Client, ask: AgentPublisher['connect']) {
  const { connect } = studio.organisations.streams.exposures;
  const { protocol = 'moq', ...asked } = ask;
  if (connect.version === 3) return connect.v3({ ...asked, protocols: [...PUBLISH_PROTOCOLS] });
  return connect.version === 2 ? connect.v2({ ...asked, protocol }) : connect.v1({ ...asked, protocol });
}

/** What sets a MoQ connection apart: its relay. */
interface Relayed {
  relay: string;
}

/** A MoQ connection: the relay URL to dial at its path, and its token apart (`relayDial`). */
type MoqConnection = Extract<Connection, Relayed>;

/** A connection by URL. */
type UrlConnection = Exclude<Connection, Relayed>;

/**
 * Where the moq CLI publishes: the relay URL at the exposure's path, its token apart, the standby relay's URL it holds
 * beside it (peers.ts), and the broadcast under it.
 */
function moqTarget(connection: MoqConnection) {
  return { ...peerDialing(connection, useRelayReach()), broadcast: connection.broadcast };
}

/**
 * Where MediaMTX pushes the exposure, as its `forward` names it (mediamtx/push.ts). Throws for a protocol the agent
 * cannot push by, or a URL it cannot read, saying nothing of the URL: it is a secret.
 */
function pushTarget(exposureId: string, connection: UrlConnection): PushDestination {
  const { protocol } = connection;
  if (!isUrlProtocol(protocol) || !PUBLISH_PROTOCOLS.some(publishes => publishes === protocol)) {
    throw new Error(`Exposure ${exposureId} is published by ${protocol}, which the agent cannot push by`);
  }
  if (!URL.canParse(connection.url)) throw new Error(`Exposure ${exposureId} is pushed to a URL that can't be read`);
  return pushDestination(protocol, connection.url, connection.token);
}

/** The `stats.connect` ask the configuration gives for where to read a gateway's traffic stats. */
type StatsConnect = RelaysSection['stats'][number];

/**
 * Where to read the gateway's traffic stats: the relay URL to dial at the stats path, and its token apart, from the
 * lease `stats.connect` gives (studio.ts); throws if it refuses.
 */
async function statsTarget(studio: Client, connections: GatewayLeases['stats'], ask: StatsConnect) {
  const { connect } = studio.organisations.gateways.stats;
  // Version 2 names the other relays to read from when the first cannot be reached; an API from before it, the one.
  const renew = () => (connect.version === 2 ? connect.v2(ask) : connect.v1(ask));
  const connection = await leased(connections, ask.gatewayId, renew);
  return relayDial(relayOf(connection), connection);
}
