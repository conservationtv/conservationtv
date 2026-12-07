import { and, eq, isNull, sql } from 'drizzle-orm';
import { exposures, gateways, streams } from '../db/schema.ts';
import { transaction, trustedTransaction, useDB } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import { useDevice } from '../middleware/device.ts';
import { usePrincipal, useUser } from '../middleware/principal.ts';
import { selectRegisteredProtocols } from '../services/gateway-endpoints.ts';
import { getStreamKey, requireOwnStream, requirePublisher, selectBrowserUser } from '../services/publishing.ts';
import { isOnSite } from '../plan/facts.ts';
import { OnwardDeliveryRule, PREFERRED_INTERNET_GATEWAY } from '../plan/rules.ts';
import { checkPlanned } from '../topology/exposures.ts';
import type { Settings } from '../topology/settings.ts';
import { chooseIngest, type IngestCandidate } from './delivery.ts';
import { selectGateway } from './connect.ts';
import { BUILTIN_GATEWAYS, BUILTIN_GATEWAY_IDS, gatewayProvider, isSingularGateway, recordOf } from './index.ts';
import { servedProtocols, type Admission, type ConnectionDetails, type EncoderServer } from './provider.ts';

// Going live (docs/shows.md): publishing a pushed stream, one with no source device of its own (a phone, a PC, OBS).
// The stream stands; its deliveries are made when they are needed. Someone going live says what they can send, and,
// since the API cannot tell for a browser or an encoder, whether they are on one of the organisation's networks; the
// API picks the gateway as a reader's is picked (`chooseIngest`, src/gateways/delivery.ts) and makes sure the chain
// exists, in one trusted transaction, once `requirePublisher` has decided what row-level security would:
//
//   ingest  an exposure of the stream at that gateway, with no upstream and no pinned publisher: what is published to;
//   onward  at a gateway on site (`isOnSite`, src/plan/facts.ts: one an agent runs, on a network), an exposure at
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
// encoder that only takes a URL, what to publish one of its deliveries with (`deliveryPublishing`), which makes nothing.
//
// Who publishes: a member with the right to (`streamPublisher`, which administrators hold), signed in, or their
// browser's own device, signing as it, on their behalf. No other device publishes a pushed stream. A member's personal
// stream (src/db/schemas/publishing.ts) is published by that member alone; any publisher publishes a shared one.

const ONWARD_GATEWAY = PREFERRED_INTERNET_GATEWAY;

/**
 * What a publisher asks: the protocols it can send, in its order of preference, the network it is on, if any, and the
 * one gateway it publishes to, if it names one.
 */
export interface PublishAsk {
  protocols: readonly string[];
  networkId: string | null;
  gatewayId?: string;
}

export interface PublishLocation {
  organisationId: string;
  streamId: string;
}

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

async function ingestCandidates(organisationId: string, named: string | undefined): Promise<IngestCandidate[]> {
  const candidates = await everyIngest(organisationId);
  if (named !== undefined) return candidates.filter(candidate => candidate.gatewayId === named);
  return candidates.filter(candidate => !candidate.singular);
}

interface EveryIngest extends IngestCandidate {
  singular: boolean;
}

async function everyIngest(organisationId: string): Promise<EveryIngest[]> {
  const db = useDB();
  const own = await db
    .select({ id: gateways.id, kind: gateways.kind, networkId: gateways.networkId, settings: gateways.settings })
    .from(gateways)
    .where(eq(gateways.organisationId, organisationId))
    .orderBy(gateways.id);
  const served = await selectRegisteredProtocols(organisationId);
  const builtin = BUILTIN_GATEWAY_IDS.map(id => ({
    gatewayId: id,
    networkId: null,
    ingest: BUILTIN_GATEWAYS[id].ingest,
    singular: false
  }));
  const registered = own.flatMap(gateway => {
    const ingest = ingestOf(gateway, served.get(gateway.id) ?? new Set());
    const singular = isSingularGateway(gateway.id, gateway.kind);
    return ingest.length === 0 ? [] : [{ gatewayId: gateway.id, networkId: gateway.networkId, ingest, singular }];
  });
  return [...builtin, ...registered];
}

interface OwnGateway {
  id: string;
  kind: string;
  settings: Settings;
}

function ingestOf(gateway: OwnGateway, registered: ReadonlySet<string>): readonly string[] {
  try {
    const provider = gatewayProvider(gateway.id, gateway.kind);
    return servedProtocols(provider, 'ingest', registered, gateway.settings);
  } catch {
    return [];
  }
}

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

async function ensureChain(organisationId: string, streamId: string, gateway: IngestCandidate) {
  const db = useDB();
  const { gatewayId } = gateway;
  await db.execute(sqlChainLock(streamId));
  const existing = await selectIngest(streamId, gatewayId);
  const ingestId = existing ?? (await insertExposure(organisationId, streamId, gatewayId, null));
  await checkPlanned(organisationId, gatewayId, ingestId);
  const read = await selectGateway(organisationId, gatewayId);
  const onSite = isOnSite(recordOf(gatewayId, read.kind, read.settings, false).host, gateway.networkId);
  const fedAlready = await hasOnward(streamId, ONWARD_GATEWAY, ingestId);
  const onward = OnwardDeliveryRule({ gatewayId, onSite, fedAlready });
  if (onward !== null) await insertExposure(organisationId, streamId, onward.gatewayId, ingestId);
  return { ingestId, made: existing === undefined || onward !== null, gateway: read };
}

async function insertExposure(organisationId: string, streamId: string, gatewayId: string, upstream: string | null) {
  const db = useDB();
  const [row] = await db
    .insert(exposures)
    .values({ organisationId, streamId, gatewayId, publisherDeviceId: null, upstreamExposureId: upstream, params: {} })
    .returning({ id: exposures.id });
  return row!.id;
}

function sqlChainLock(streamId: string) {
  return sql`select pg_advisory_xact_lock(hashtextextended(${`exposure-chain:${streamId}`}, 0))`;
}

function ingestTarget(location: PublishLocation, userId: string, ask: PublishAsk) {
  const { organisationId, streamId } = location;
  return trustedTransaction(
    async () => {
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
      const candidates = await ingestCandidates(organisationId, ask.gatewayId);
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
  const { exposureId, gateway, served, protocol, made } = await ingestTarget(location, userId, ask);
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
  const admitted = admission === 'own' || key !== null;
  if (provider.encoder === undefined || !admitted) {
    return { ...publishing, encoders: provider.encoder !== undefined, servers: [] };
  }
  const request = { organisationId, gatewayId: gateway.id, delivery: { id: exposureId }, key: key ?? '' };
  const servers = await provider.encoder(request, gateway.settings);
  return { ...publishing, encoders: true, servers };
}
