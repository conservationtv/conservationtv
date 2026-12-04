import type { Protocol } from '@conservationtv/protocols';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { exposures, gateways, streams } from '../db/schema.ts';
import { transaction, trustedTransaction, useDB } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import { useDevice } from '../middleware/device.ts';
import { usePrincipal, useUser } from '../middleware/principal.ts';
import { selectRegisteredProtocols } from '../services/gateway-endpoints.ts';
import {
  ensureStreamKey,
  getStreamKey,
  requireOwnStream,
  requirePublisher,
  selectBrowserUser
} from '../services/publishing.ts';
import { checkExposureGateway } from '../topology/exposures.ts';
import type { Settings } from '../topology/settings.ts';
import { chooseIngest, type IngestCandidate } from './delivery.ts';
import { selectGateway } from './connect.ts';
import { BUILTIN_GATEWAYS, BUILTIN_GATEWAY_IDS, gatewayProvider, isSingularGateway } from './index.ts';
import {
  servedProtocols,
  type Admission,
  type ConnectionDetails,
  type EncoderServer,
  type GatewayProvider
} from './provider.ts';

// Going live (docs/shows.md): publishing a pushed stream, one with no source device of its own (a phone, a PC, OBS).
// The stream stands; its deliveries are made when they are needed. Someone going live says what they can send, and,
// since the API cannot tell for a browser or an encoder, whether they are on one of the organisation's networks; the
// API picks the gateway as a reader's is picked (`chooseIngest`, src/gateways/delivery.ts) and makes sure the chain
// exists, in one trusted transaction, once `requirePublisher` has decided what row-level security would:
//
//   ingest  an exposure of the stream at that gateway, with no upstream and no pinned publisher: what is published to;
//   onward  at a gateway whose provider says so (`onward`: one an agent runs) on a network, an exposure at
//           conservation.tv whose upstream is the ingest, which the agent running the ingest's gateway republishes by
//           MoQ, as it does a camera's (src/configuration/plan). A gateway no agent runs, such as an IRLrelays relay,
//           or one on the internet, which no network's agent runs, has none: nothing could republish it, and its
//           readers (an output's agent) read it there.
//
// A singular gateway (src/gateways/provider.ts), with one place for a stream, is never chosen: it is published to
// only when the publisher names it (`gatewayId`), and then only by the stream it already holds, or while it holds
// nothing (`in_use` otherwise, src/topology/exposures.ts).
//
// They are plumbing, made once and kept, so a URL an encoder saved keeps working. Then the publisher is given a
// short-lived credential for the ingest at its gateway, as a reader is given one to read (`publishStream`), or, for an
// encoder that only takes a URL, where to publish with the stream's key (`encoderIngest`).
//
// Who publishes: a member with the right to (`streamPublisher`, which administrators hold), signed in, or their
// browser's own device, signing as it, on their behalf. No other device publishes a pushed stream. A member's personal
// stream (src/db/schemas/publishing.ts) is published by that member alone; any publisher publishes a shared one.

/** The gateway conservation.tv readers watch from, which an ingest elsewhere is republished to. */
const ONWARD_GATEWAY = 'conservationtv';

/**
 * What a publisher asks: the protocols it can send, in its order of preference, the network it is on, if any, and the
 * one gateway it publishes to, if it names one.
 */
export interface PublishAsk {
  protocols: readonly string[];
  networkId: string | null;
  gatewayId?: string;
}

/** A stream, by where it is published: `organisations/{organisationId}/streams/{streamId}`. */
export interface PublishLocation {
  organisationId: string;
  streamId: string;
}

/**
 * The protocols an encoder that only takes a URL can send, in the order a gateway is chosen by them: what OBS and
 * phones' streaming apps take, SRTLA and RIST last, which only a hosted relay is published to so far. The gateway
 * chosen offers each of its own that it has a server for (`encoder`).
 */
const ENCODER_PROTOCOLS = ['rtmps', 'srt', 'rtmp', 'webrtc', 'srtla', 'rist'] as const satisfies readonly Protocol[];

/** The member the caller publishes for: themselves, or the member whose browser's device signed. `forbidden` for any other device. */
async function publishingUser(organisationId: string) {
  const caller = usePrincipal();
  if (caller.kind !== 'device') return caller.id;
  const device = useDevice();
  if (device.organisationId !== organisationId) throw new ApiFailure('not_found');
  const userId = await trustedTransaction(() => selectBrowserUser(organisationId, device.id), {
    name: 'publish.browser'
  });
  if (userId === undefined) throw new ApiFailure('forbidden');
  return userId;
}

/** Which gateways may be published to: any, or only those an encoder that only takes a URL is given servers for. */
type IngestFor = 'publisher' | 'encoder';

/**
 * Every gateway of the organisation's and the built-in ones, as ingest candidates, each by the protocols it has a
 * server for now (`servedProtocols`), so a publisher is never handed one to be refused `gateway_unavailable`: built in
 * first, then oldest first. For an encoder, only those whose provider gives it servers (`encoder`). Only the one named,
 * when one is; and a singular gateway only when it is named.
 */
async function ingestCandidates(
  organisationId: string,
  publisher: IngestFor,
  named: string | undefined
): Promise<IngestCandidate[]> {
  const candidates = await everyIngest(organisationId, publisher);
  if (named !== undefined) return candidates.filter(candidate => candidate.gatewayId === named);
  return candidates.filter(candidate => !candidate.singular);
}

/** An ingest candidate, with whether its gateway is singular: published to only when it is named. */
interface EveryIngest extends IngestCandidate {
  singular: boolean;
}

/** Every gateway of the organisation's and the built-in ones, as ingest candidates, with whether each is singular. */
async function everyIngest(organisationId: string, publisher: IngestFor): Promise<EveryIngest[]> {
  const db = useDB();
  const own = await db
    .select({ id: gateways.id, kind: gateways.kind, networkId: gateways.networkId, settings: gateways.settings })
    .from(gateways)
    .where(eq(gateways.organisationId, organisationId))
    .orderBy(gateways.id);
  const served = await selectRegisteredProtocols(organisationId);
  const takes = (provider: GatewayProvider) => publisher === 'publisher' || provider.encoder !== undefined;
  const builtin = BUILTIN_GATEWAY_IDS.filter(id => takes(BUILTIN_GATEWAYS[id])).map(id => ({
    gatewayId: id,
    networkId: null,
    ingest: BUILTIN_GATEWAYS[id].ingest,
    singular: false
  }));
  const registered = own.flatMap(gateway => {
    const ingest = ingestOf(gateway, served.get(gateway.id) ?? new Set(), takes);
    const singular = isSingularGateway(gateway.id, gateway.kind);
    return ingest.length === 0 ? [] : [{ gatewayId: gateway.id, networkId: gateway.networkId, ingest, singular }];
  });
  return [...builtin, ...registered];
}

/** One of the organisation's gateways, as an ingest candidate is read. */
interface OwnGateway {
  id: string;
  kind: string;
  settings: Settings;
}

/**
 * The protocols a gateway is published to that it has a server for now: none for a kind with no provider, or one the
 * publisher does not `take`.
 */
function ingestOf(
  gateway: OwnGateway,
  registered: ReadonlySet<string>,
  takes: (provider: GatewayProvider) => boolean
): readonly string[] {
  try {
    const provider = gatewayProvider(gateway.id, gateway.kind);
    if (!takes(provider)) return [];
    return servedProtocols(provider, 'ingest', registered, gateway.settings);
  } catch {
    return [];
  }
}

/** The stream's exposure at the gateway that nothing feeds but its publisher, if it has one. */
async function selectIngest(streamId: string, gatewayId: string) {
  const db = useDB();
  const [row] = await db
    .select({ id: exposures.id })
    .from(exposures)
    .where(
      and(
        eq(exposures.streamId, streamId),
        eq(exposures.gatewayId, gatewayId),
        isNull(exposures.upstreamExposureId),
        isNull(exposures.publisherDeviceId)
      )
    )
    .orderBy(exposures.id)
    .limit(1);
  return row?.id;
}

/** Whether the stream has an exposure at the gateway fed by this one. */
async function hasOnward(streamId: string, gatewayId: string, upstreamExposureId: string) {
  const db = useDB();
  const [row] = await db
    .select({ id: exposures.id })
    .from(exposures)
    .where(
      and(
        eq(exposures.streamId, streamId),
        eq(exposures.gatewayId, gatewayId),
        eq(exposures.upstreamExposureId, upstreamExposureId)
      )
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The stream's ingest at the gateway, made if it has none, and its onward hop to conservation.tv for a gateway whose
 * provider says so (`onward`) on a network, whose agent republishes it, with whether either was made now (a change of
 * configuration, audited as one), and the gateway as it is read. One chain change of the stream at a time: the same
 * lock `checkChain` takes. `in_use` for a singular gateway that holds another stream's exposure.
 */
async function ensureChain(organisationId: string, streamId: string, gateway: IngestCandidate) {
  const db = useDB();
  const { gatewayId } = gateway;
  await db.execute(sqlChainLock(streamId));
  const existing = await selectIngest(streamId, gatewayId);
  // Its ingest: fed by whoever pushes the stream, so with no upstream and no pinned publisher.
  const ingest = { id: existing ?? null, streamId, publisherDeviceId: null, upstreamExposureId: null };
  await checkExposureGateway(organisationId, gatewayId, ingest);
  const ingestId = existing ?? (await insertExposure(organisationId, streamId, gatewayId, null));
  const read = await selectGateway(organisationId, gatewayId);
  const provider = gatewayProvider(gatewayId, read.kind);
  const republished = gatewayId !== ONWARD_GATEWAY && provider.onward && gateway.networkId !== null;
  const onward = republished && !(await hasOnward(streamId, ONWARD_GATEWAY, ingestId));
  if (onward) await insertExposure(organisationId, streamId, ONWARD_GATEWAY, ingestId);
  return { ingestId, made: existing === undefined || onward, gateway: read };
}

/** A new exposure of the stream, unpinned: the system decides who sends it. */
async function insertExposure(organisationId: string, streamId: string, gatewayId: string, upstream: string | null) {
  const db = useDB();
  const [row] = await db
    .insert(exposures)
    .values({ organisationId, streamId, gatewayId, publisherDeviceId: null, upstreamExposureId: upstream, params: {} })
    .returning({ id: exposures.id });
  return row!.id;
}

/** Serialises changes to one stream's chain, as `checkChain` (src/topology/exposures.ts) does. */
function sqlChainLock(streamId: string) {
  return sql`select pg_advisory_xact_lock(hashtextextended(${`exposure-chain:${streamId}`}, 0))`;
}

/**
 * Where the user publishes the stream, decided and made in one trusted transaction: `not_found` for a stream they
 * cannot see, `forbidden` unless they may publish or for someone else's personal stream, `not_pushed` for a stream
 * with a source of its own, and `no_ingest` when no gateway they reach is published to by a protocol they named. With
 * whether its chain was made now.
 */
function ingestTarget(location: PublishLocation, userId: string, ask: PublishAsk, publisher: IngestFor) {
  const { organisationId, streamId } = location;
  return trustedTransaction(
    async () => {
      // Refusals first, in the order row-level security would make them (membership and the right to publish, then
      // the stream, then whose it is); then the gateway chosen, and its chain made, under the stream's lock.
      await requirePublisher(organisationId, userId);
      const db = useDB();
      const [stream] = await db
        .select({ sourceDeviceId: streams.sourceDeviceId })
        .from(streams)
        .where(and(eq(streams.organisationId, organisationId), eq(streams.id, streamId)))
        .for('update');
      if (stream === undefined) throw new ApiFailure('not_found');
      if (stream.sourceDeviceId !== null) throw new ApiFailure('not_pushed');
      await requireOwnStream(organisationId, streamId, userId);
      const candidates = await ingestCandidates(organisationId, publisher, ask.gatewayId);
      const chosen = chooseIngest(candidates, ask);
      if (chosen === undefined) throw new ApiFailure('no_ingest');
      const { ingestId, made, gateway } = await ensureChain(organisationId, streamId, chosen.candidate);
      const registered = await selectRegisteredProtocols(organisationId);
      const served = registered.get(gateway.id) ?? new Set<string>();
      return { exposureId: ingestId, gateway, served, protocol: chosen.protocol, made };
    },
    { name: 'publish.ingest' }
  );
}

/**
 * Publish a pushed stream: the ingest chosen and made for the caller (`exposureId`, at `gatewayId`), and a short-lived
 * credential to publish it there by the first protocol it named that the gateway is published to; with whether its
 * exposures were made now (`made`), which the API keeps an audit entry of.
 */
export async function publishStream(location: PublishLocation, ask: PublishAsk) {
  const caller = usePrincipal();
  const userId = await publishingUser(location.organisationId);
  const { exposureId, gateway, served, protocol, made } = await ingestTarget(location, userId, ask, 'publisher');
  const provider = gatewayProvider(gateway.id, gateway.kind);
  const connection: ConnectionDetails = await provider.connect(
    {
      organisationId: location.organisationId,
      gatewayId: gateway.id,
      delivery: { id: exposureId },
      subject: `${caller.kind}:${caller.id}`,
      action: 'publish',
      protocols: [protocol]
    },
    gateway.settings,
    served
  );
  return { exposureId, gatewayId: gateway.id, connection, made };
}

/**
 * Where an encoder that only takes a URL publishes the stream: its standing ingest at a gateway that admits an encoder
 * by the stream's key, on the network the member says it is on or the internet, or the one gateway they name, made if
 * need be; the key, read in the member's request session (made now if the stream has none); and, for each protocol the
 * gateway's servers are known for, what to paste. A gateway with addresses of its own, such as an IRLrelays relay, is
 * pasted those, and ignores the key. Members only, with the right to publish. `gateway_unavailable` when none of its
 * servers is known, as while no agent runs it.
 */
export async function encoderIngest(location: PublishLocation, networkId: string | null, gatewayId?: string) {
  const member = useUser();
  const ask = { protocols: ENCODER_PROTOCOLS, networkId, gatewayId };
  const { exposureId, gateway } = await ingestTarget(location, member.id, ask, 'encoder');
  const { key, createdAt } = await transaction(() => ensureStreamKey(location.organisationId, location.streamId));
  const provider = gatewayProvider(gateway.id, gateway.kind);
  const request = { organisationId: location.organisationId, gatewayId: gateway.id, delivery: { id: exposureId }, key };
  const servers: EncoderServer[] = provider.encoder ? await provider.encoder(request, gateway.settings) : [];
  if (servers.length === 0) throw new ApiFailure('gateway_unavailable', { cause: 'No server of the gateway is known' });
  return { exposureId, gatewayId: gateway.id, key, keyCreatedAt: createdAt, servers };
}

/** What someone outside the organisation publishes one delivery of a pushed stream with. */
export interface DeliveryPublishing {
  exposureId: string;
  gatewayId: string;
  /** Whether the gateway gives an encoder that only takes a URL anything to paste: false for one published to only from the studio. */
  encoders: boolean;
  /** How the gateway admits an encoder: by the stream's key, or by addresses of its own that carry what admits them. */
  admission: Admission;
  /** The stream's key: null for a stream that has none yet. */
  key: string | null;
  keyCreatedAt: Date | null;
  /** What to paste, by protocol: none while the stream has no key the gateway admits by, or none of its servers is known. */
  servers: EncoderServer[];
}

/**
 * What an encoder publishes one delivery of a pushed stream with, as it stands: nothing is chosen and nothing is made.
 * The delivery is one the stream already has; the key is the stream's, read in the member's request session, if it has
 * one; and, for each protocol the gateway's servers are known for, what to paste. A gateway with addresses of its own
 * gives them whether or not the stream has a key. Members only, with the right to publish: `not_found` for a stream or
 * a delivery they cannot see, `forbidden` unless they may publish or for someone else's personal stream, `not_pushed`
 * for a stream with a source of its own.
 */
export async function deliveryPublishing(location: PublishLocation, exposureId: string): Promise<DeliveryPublishing> {
  const member = useUser();
  const { organisationId, streamId } = location;
  const gateway = await trustedTransaction(
    async () => {
      await requirePublisher(organisationId, member.id);
      const db = useDB();
      const [row] = await db
        .select({ sourceDeviceId: streams.sourceDeviceId, gatewayId: exposures.gatewayId })
        .from(exposures)
        .innerJoin(streams, eq(streams.id, exposures.streamId))
        .where(
          and(
            eq(exposures.organisationId, organisationId),
            eq(exposures.streamId, streamId),
            eq(exposures.id, exposureId)
          )
        );
      if (row === undefined) throw new ApiFailure('not_found');
      if (row.sourceDeviceId !== null) throw new ApiFailure('not_pushed');
      await requireOwnStream(organisationId, streamId, member.id);
      return selectGateway(organisationId, row.gatewayId);
    },
    { name: 'publish.delivery' }
  );
  const held = await transaction(() => getStreamKey(organisationId, streamId));
  const provider = gatewayProvider(gateway.id, gateway.kind);
  const { admission } = provider;
  const key = held?.key ?? null;
  const publishing = { exposureId, gatewayId: gateway.id, admission, key, keyCreatedAt: held?.createdAt ?? null };
  // A gateway that admits by the stream's key has nothing to paste until the stream has one.
  const admitted = admission === 'own' || key !== null;
  if (provider.encoder === undefined || !admitted) {
    return { ...publishing, encoders: provider.encoder !== undefined, servers: [] };
  }
  const request = { organisationId, gatewayId: gateway.id, delivery: { id: exposureId }, key: key ?? '' };
  const servers = await provider.encoder(request, gateway.settings);
  return { ...publishing, encoders: true, servers };
}
