import { placedStreams } from '@conservationtv/shows';
import { exposureSubject } from '@conservationtv/reports';
import { and, eq } from 'drizzle-orm';
import { devices, exposures, gateways, outputDevices, outputPreviews, outputs } from '../db/schema.ts';
import { ApiFailure } from '../errors.ts';
import { transaction, trustedTransaction, useDB } from '../db/transaction.ts';
import { loadFacts } from '../plan/load.ts';
import { carries, legInto, plan, watches } from '../plan/plan.ts';
import { isFailing } from '../health/status.ts';
import { useDevice, type AuthenticatedDevice } from '../middleware/device.ts';
import { usePrincipal } from '../middleware/principal.ts';
import { readShowFacts } from '../shows/lineup.ts';
import type { OutputReader } from '../shows/reach.ts';
import { resolveShow } from '../shows/resolve.ts';
import { BUILTIN_GATEWAY_IDS, BUILTIN_GATEWAYS, gatewayProvider, isBuiltinGateway } from './index.ts';
import { chooseDelivery, reachable, type DeliveryCandidate, type DeliveryReader } from './delivery.ts';
import { askGateway } from './live.ts';
import type { Protocol } from '@conservationtv/protocols';
import {
  servedProtocols,
  type ConnectionAction,
  type ConnectionDetails,
  type RequestedConnection,
  type StatsConnection
} from './provider.ts';
import { selectRegisteredProtocols } from '../services/gateway-endpoints.ts';
import { getOrganisation } from '../services/organisations.ts';
import { selectDeviceOutput } from '../services/outputs.ts';
import { getStream } from '../services/streams.ts';
import { listSubjectStates } from '../services/subjects.ts';

export interface StreamLocation {
  organisationId: string;
  streamId: string;
}

export interface ExposureLocation extends StreamLocation {
  exposureId: string;
}

export interface PreviewLocation {
  organisationId: string;
  outputId: string;
  previewId: string;
}

export type ConnectionAsk = Pick<RequestedConnection, 'action' | 'protocols'>;

/** The exposure, if it is visible to the transaction. */
async function selectExposure(location: ExposureLocation) {
  const db = useDB();
  const [exposure] = await db
    .select({
      id: exposures.id,
      gatewayId: exposures.gatewayId,
      publisherDeviceId: exposures.publisherDeviceId,
      upstreamExposureId: exposures.upstreamExposureId
    })
    .from(exposures)
    .where(
      and(
        eq(exposures.organisationId, location.organisationId),
        eq(exposures.streamId, location.streamId),
        eq(exposures.id, location.exposureId)
      )
    );
  return exposure;
}
type VisibleExposure = NonNullable<Awaited<ReturnType<typeof selectExposure>>>;

async function selectPreview(location: PreviewLocation) {
  const db = useDB();
  const [preview] = await db
    .select({ id: outputPreviews.id, gatewayId: outputPreviews.gatewayId, outputDeviceId: outputDevices.deviceId })
    .from(outputPreviews)
    .leftJoin(outputDevices, eq(outputDevices.outputId, outputPreviews.outputId))
    .where(
      and(
        eq(outputPreviews.organisationId, location.organisationId),
        eq(outputPreviews.outputId, location.outputId),
        eq(outputPreviews.id, location.previewId)
      )
    );
  return preview;
}
type VisiblePreview = NonNullable<Awaited<ReturnType<typeof selectPreview>>>;

/** A delivery's gateway, as its provider reads it: a built-in one has no settings, since where it is is the deployment's. */
export async function selectGateway(organisationId: string, gatewayId: string) {
  if (isBuiltinGateway(gatewayId)) return { id: gatewayId, kind: BUILTIN_GATEWAYS[gatewayId].kind, settings: {} };
  const db = useDB();
  const [gateway] = await db
    .select({ id: gateways.id, kind: gateways.kind, settings: gateways.settings })
    .from(gateways)
    .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, gatewayId)));
  return gateway!;
}

async function organisationPlan(organisationId: string) {
  const { facts } = await loadFacts(organisationId);
  return { facts, planned: plan(facts) };
}

async function publishes(device: AuthenticatedDevice, location: ExposureLocation, exposure: VisibleExposure) {
  const { planned } = await organisationPlan(location.organisationId);
  const leg = legInto(planned, exposure.id);
  return leg !== undefined && carries(leg, device.id, exposure.publisherDeviceId !== null);
}

async function publishesFrom(deviceId: string, location: ExposureLocation) {
  const { facts } = await organisationPlan(location.organisationId);
  const stream = facts.streams.find(candidate => candidate.id === location.streamId);
  const fed = stream?.deliveries.filter(delivery => delivery.feedDeliveryId === location.exposureId) ?? [];
  return fed.some(delivery => delivery.pinnedDeviceId === deviceId);
}

async function covers(deviceId: string, location: ExposureLocation) {
  const { planned } = await organisationPlan(location.organisationId);
  const leg = legInto(planned, location.exposureId);
  return leg !== undefined && watches(leg, deviceId);
}

async function selectGatewayNetwork(gatewayId: string) {
  if (isBuiltinGateway(gatewayId)) return null;
  const db = useDB({ trusted: true });
  const [gateway] = await db.select({ networkId: gateways.networkId }).from(gateways).where(eq(gateways.id, gatewayId));
  return gateway?.networkId ?? null;
}

async function reads(device: AuthenticatedDevice, location: ExposureLocation, exposure: VisibleExposure) {
  if (await publishesFrom(device.id, location)) return true;
  if (await covers(device.id, location)) return true;
  if (!(await outputReads(device.id, location))) return false;
  const reader = await deviceReader(device, []);
  const networkId = await selectGatewayNetwork(exposure.gatewayId);
  return reachable({ gatewayId: exposure.gatewayId, networkId }, reader);
}

async function outputReads(deviceId: string, location: StreamLocation) {
  const output = await selectDeviceOutput(deviceId);
  if (output?.organisationId !== location.organisationId) return false;
  if (output.control === 'external') return true;
  if (output.showId === null) return false;
  const facts = await readShowFacts({ showId: output.showId, organisationId: output.organisationId });
  if (facts === undefined) return false;
  return placedStreams(resolveShow(facts)).includes(location.streamId);
}

async function connection(
  location: ExposureLocation,
  subject: string,
  allowed: (exposure: VisibleExposure) => boolean | Promise<boolean>
) {
  const exposure = await selectExposure(location);
  if (!exposure) throw new ApiFailure('not_found');
  if (!(await allowed(exposure))) throw new ApiFailure('forbidden');
  const gateway = await selectGateway(location.organisationId, exposure.gatewayId);
  const registered = await selectGatewayProtocols(location.organisationId, gateway.id);
  const delivery = { id: exposure.id };
  return { organisationId: location.organisationId, subject, delivery, gateway, registered };
}

async function selectGatewayProtocols(organisationId: string, gatewayId: string): Promise<ReadonlySet<string>> {
  if (isBuiltinGateway(gatewayId)) return new Set();
  const registered = await selectRegisteredProtocols(organisationId);
  return registered.get(gatewayId) ?? new Set();
}

async function previewConnection(
  location: PreviewLocation,
  subject: string,
  allowed: (preview: VisiblePreview) => boolean
) {
  const preview = await selectPreview(location);
  if (!preview) throw new ApiFailure('not_found');
  if (!allowed(preview)) throw new ApiFailure('forbidden');
  const gateway = await selectGateway(location.organisationId, preview.gatewayId);
  const registered = await selectGatewayProtocols(location.organisationId, gateway.id);
  const delivery = { id: preview.id };
  return { organisationId: location.organisationId, subject, delivery, gateway, registered };
}

/**
 * What the caller may connect to. A member decides in their request session, so row-level security decides
 * visibility, and only reads: they publish from a device, such as their browser's, which signs instead. A device is
 * decided by trusted code, since a device principal cannot read the topology itself.
 */
async function callerConnection(location: ExposureLocation, action: ConnectionAction) {
  const caller = usePrincipal();
  const subject = `${caller.kind}:${caller.id}`;
  if (caller.kind === 'device') {
    const device = useDevice();
    if (device.organisationId !== location.organisationId) throw new ApiFailure('not_found');
    return trustedTransaction(() =>
      connection(location, subject, exposure =>
        action === 'publish' ? publishes(device, location, exposure) : reads(device, location, exposure)
      )
    );
  }
  return transaction(() => connection(location, subject, () => action === 'read'));
}

async function callerPreviewConnection(location: PreviewLocation, action: ConnectionAction) {
  const caller = usePrincipal();
  const subject = `${caller.kind}:${caller.id}`;
  if (caller.kind === 'device') {
    const device = useDevice();
    if (device.organisationId !== location.organisationId) throw new ApiFailure('not_found');
    return trustedTransaction(() =>
      previewConnection(location, subject, preview => action === 'publish' && preview.outputDeviceId === device.id)
    );
  }
  return transaction(() => previewConnection(location, subject, () => action === 'read'));
}

interface ConnectionTarget extends Pick<RequestedConnection, 'organisationId' | 'subject' | 'delivery'> {
  gateway: Awaited<ReturnType<typeof selectGateway>>;
  registered: ReadonlySet<string>;
}

function connectTarget(target: ConnectionTarget, ask: ConnectionAsk): Promise<ConnectionDetails> {
  const { gateway, registered, ...delivered } = target;
  const provider = gatewayProvider(gateway.id, gateway.kind);
  return provider.connect({ ...delivered, gatewayId: gateway.id, ...ask }, gateway.settings, registered);
}

export async function connectExposure(location: ExposureLocation, ask: ConnectionAsk): Promise<ConnectionDetails> {
  const target = await callerConnection(location, ask.action);
  return connectTarget(target, ask);
}

export interface StreamAsk {
  protocols: string[];
}

type CandidateGateway = Awaited<ReturnType<typeof selectGateway>>;

interface RegisteredGateway extends CandidateGateway {
  registered: ReadonlySet<string>;
}

async function streamCandidates(location: StreamLocation, pushed: boolean) {
  const db = useDB();
  const { organisationId, streamId } = location;
  const rows = await db
    .select({ id: exposures.id, gatewayId: exposures.gatewayId })
    .from(exposures)
    .where(and(eq(exposures.organisationId, organisationId), eq(exposures.streamId, streamId)))
    .orderBy(exposures.id);
  const own = await db
    .select({ id: gateways.id, kind: gateways.kind, networkId: gateways.networkId, settings: gateways.settings })
    .from(gateways)
    .where(eq(gateways.organisationId, organisationId));
  const subjectIds = rows.map(row => exposureSubject(row.id));
  const states = new Map((await listSubjectStates(organisationId, { subjectIds })).map(row => [row.subjectId, row]));
  const registered = await selectRegisteredProtocols(organisationId);
  const at = new Map<string, RegisteredGateway>();
  const candidates = rows.flatMap((row): DeliveryCandidate[] => {
    const gateway = isBuiltinGateway(row.gatewayId)
      ? { id: row.gatewayId, kind: BUILTIN_GATEWAYS[row.gatewayId].kind, networkId: null, settings: {} }
      : own.find(candidate => candidate.id === row.gatewayId);
    if (gateway === undefined) return [];
    const served = registered.get(gateway.id) ?? new Set<string>();
    at.set(gateway.id, { id: gateway.id, kind: gateway.kind, settings: gateway.settings, registered: served });
    const egress = egressOf(gateway, served);
    const failing = isFailing(states.get(exposureSubject(row.id)));
    const { networkId } = gateway;
    return [{ exposureId: row.id, gatewayId: row.gatewayId, networkId, egress, failing }];
  });
  return { candidates, gateways: at, pushed };
}
type StreamCandidates = Awaited<ReturnType<typeof streamCandidates>>;

function egressOf(gateway: CandidateGateway, registered: ReadonlySet<string>): Protocol[] {
  try {
    const provider = gatewayProvider(gateway.id, gateway.kind);
    return servedProtocols(provider, 'egress', registered, gateway.settings);
  } catch {
    return [];
  }
}

const READER_COLUMNS = { networkId: devices.networkId, inputGatewayId: outputs.inputGatewayId };

async function deviceReader(device: AuthenticatedDevice, protocols: string[]): Promise<DeliveryReader> {
  const db = useDB({ trusted: true });
  const [row] = await db
    .select(READER_COLUMNS)
    .from(devices)
    .leftJoin(outputDevices, eq(outputDevices.deviceId, devices.id))
    .leftJoin(outputs, eq(outputs.id, outputDevices.outputId))
    .where(eq(devices.id, device.id));
  return { networkId: row?.networkId ?? null, inputGatewayId: row?.inputGatewayId ?? null, protocols };
}

/**
 * The outputs following the show that have an agent, each as its agent reads (`deviceReader`), as the transaction sees
 * them, oldest first: an output with no agent reads nothing.
 */
export function selectShowReaders(organisationId: string, showId: string): Promise<OutputReader[]> {
  const db = useDB();
  return db
    .select({ outputId: outputs.id, ...READER_COLUMNS })
    .from(outputs)
    .innerJoin(outputDevices, eq(outputDevices.outputId, outputs.id))
    .innerJoin(devices, eq(devices.id, outputDevices.deviceId))
    .where(and(eq(outputs.organisationId, organisationId), eq(outputs.showId, showId)))
    .orderBy(outputs.id);
}

/** Each gateway's network, as the transaction sees them: the built-in ones on the internet (null), then its own. */
export async function selectGatewayNetworks(organisationId: string): Promise<Map<string, string | null>> {
  const db = useDB();
  const own = await db
    .select({ id: gateways.id, networkId: gateways.networkId })
    .from(gateways)
    .where(eq(gateways.organisationId, organisationId));
  const builtin = BUILTIN_GATEWAY_IDS.map((id): [string, string | null] => [id, null]);
  const owned = own.map((gateway): [string, string | null] => [gateway.id, gateway.networkId]);
  return new Map([...builtin, ...owned]);
}

async function withPlayable(read: StreamCandidates, organisationId: string): Promise<StreamCandidates> {
  const answers = await Promise.all(
    [...read.gateways.values()].map(async gateway => {
      const playable = playableOf(gateway.id, gateway.kind);
      if (playable === undefined) return [];
      const deliveryIds = read.candidates.filter(c => c.gatewayId === gateway.id).map(c => c.exposureId);
      try {
        const answer = await playable({
          organisationId,
          gatewayId: gateway.id,
          settings: gateway.settings,
          deliveryIds
        });
        return Object.entries(answer);
      } catch (error) {
        console.warn(JSON.stringify({ event: 'playable_unanswered', gatewayId: gateway.id, cause: String(error) }));
        return [];
      }
    })
  );
  const playable = new Map(answers.flat());
  const candidates = read.candidates.map(candidate => {
    const now = playable.get(candidate.exposureId);
    if (now === undefined) return candidate;
    return { ...candidate, egress: candidate.egress.filter(protocol => now.some(playable => playable === protocol)) };
  });
  return { ...read, candidates };
}

function playableOf(gatewayId: string, kind: string) {
  try {
    return gatewayProvider(gatewayId, kind).playable;
  } catch {
    return undefined;
  }
}

async function withLiveness(read: StreamCandidates, organisationId: string, subject: string) {
  const { candidates, gateways: at, pushed } = read;
  if (!pushed || candidates.length < 2) return candidates;
  const answers = await Promise.all(
    [...at.values()].map(async gateway => {
      const deliveryIds = candidates.filter(c => c.gatewayId === gateway.id).map(c => c.exposureId);
      const ask = { organisationId, gatewayId: gateway.id, kind: gateway.kind, deliveryIds, subject };
      const answer = await askGateway(ask);
      return Object.entries(answer.live);
    })
  );
  const live = new Map(answers.flat());
  return candidates.map(candidate => ({ ...candidate, live: live.get(candidate.exposureId) ?? null }));
}

async function callerStreamCandidates(location: StreamLocation, ask: StreamAsk) {
  const caller = usePrincipal();
  const subject = `${caller.kind}:${caller.id}`;
  if (caller.kind === 'device') {
    const device = useDevice();
    if (device.organisationId !== location.organisationId) throw new ApiFailure('not_found');
    const read = await trustedTransaction(async () => {
      const stream = await getStream(location.organisationId, location.streamId);
      if (stream === undefined) throw new ApiFailure('not_found');
      if (!(await outputReads(device.id, location))) throw new ApiFailure('forbidden');
      const reader = await deviceReader(device, ask.protocols);
      return { reader, ...(await streamCandidates(location, stream.sourceDeviceId === null)) };
    });
    return { subject, ...read };
  }
  const read = await transaction(async () => {
    const stream = await getStream(location.organisationId, location.streamId);
    if (stream === undefined) throw new ApiFailure('not_found');
    return streamCandidates(location, stream.sourceDeviceId === null);
  });
  const reader: DeliveryReader = { networkId: null, inputGatewayId: null, protocols: ask.protocols };
  return { subject, reader, ...read };
}

/**
 * Read a stream by whatever delivers it: the exposure chosen for the caller (`no_delivery` when none suits it), the
 * gateway it is at, and how to connect to it there by the first protocol the caller named that it is read by.
 */
export async function connectStream(location: StreamLocation, ask: StreamAsk) {
  const asked = await callerStreamCandidates(location, ask);
  const read = { ...asked, ...(await withPlayable(asked, location.organisationId)) };
  const candidates = await withLiveness(read, location.organisationId, read.subject);
  const chosen = chooseDelivery(candidates, read.reader);
  if (chosen === undefined) throw new ApiFailure('no_delivery');
  const { candidate, protocol } = chosen;
  const { registered, ...gateway } = read.gateways.get(candidate.gatewayId)!;
  const delivery = { id: candidate.exposureId };
  const target = { organisationId: location.organisationId, subject: read.subject, delivery, gateway, registered };
  const connection = await connectTarget(target, { action: 'read', protocols: [protocol] });
  return { exposureId: candidate.exposureId, gatewayId: gateway.id, connection };
}

/**
 * How a preview at a MediaMTX gateway is read: by HLS alone. OBS encodes the programme with B-frames, which WebRTC
 * refuses, and HLS is what readers of a preview are pointed at; its publisher pushes by RTMP, which stays open.
 */
const MEDIAMTX_PREVIEW_READ_PROTOCOLS: ReadonlySet<string> = new Set(['hls']);

/**
 * Where the caller reads or publishes an output's preview, by the first protocol it asked that the gateway speaks:
 * `unsupported_protocol` to read a MediaMTX one but by HLS.
 */
export async function connectPreview(location: PreviewLocation, ask: ConnectionAsk): Promise<ConnectionDetails> {
  const target = await callerPreviewConnection(location, ask.action);
  const mediamtx = target.gateway.kind === 'mediamtx';
  if (mediamtx && ask.action === 'read') {
    const protocols = ask.protocols.filter(protocol => MEDIAMTX_PREVIEW_READ_PROTOCOLS.has(protocol));
    if (protocols.length === 0) throw new ApiFailure('unsupported_protocol');
    return connectTarget(target, { ...ask, protocols });
  }
  return connectTarget(target, ask);
}

/**
 * Where the caller reads a gateway's traffic stats about the organisation: its devices, and its members, decided in
 * their request session so row-level security decides membership. `not_found` for an organisation the caller is not
 * in, and `unsupported_gateway` for a gateway that publishes no stats, as no organisation's own gateway does.
 */
export async function connectStats(organisationId: string, gatewayId: string): Promise<StatsConnection> {
  const caller = usePrincipal();
  if (caller.kind === 'device') {
    const device = useDevice();
    if (device.organisationId !== organisationId) throw new ApiFailure('not_found');
  } else {
    const organisation = await transaction(() => getOrganisation(organisationId));
    if (!organisation) throw new ApiFailure('not_found');
  }
  const stats = isBuiltinGateway(gatewayId) ? BUILTIN_GATEWAYS[gatewayId].stats : undefined;
  if (!stats) throw new ApiFailure('unsupported_gateway');
  return stats({ organisationId, subject: `${caller.kind}:${caller.id}` });
}
