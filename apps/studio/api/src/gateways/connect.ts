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
import { selectMadeSizes } from '../topology/exposures.ts';
import { getOrganisation } from '../services/organisations.ts';
import { selectDeviceOutput } from '../services/outputs.ts';
import { getStream } from '../services/streams.ts';
import { listSubjectStates } from '../services/subjects.ts';

// Who may connect to an exposure, a stream or an output's preview, and which provider gives them its connection
// details: the same gateway providers for all, each a delivery at its gateway. Members read, signed in. Devices
// connect for what they publish: a device publishes the exposures it is the pinned publisher of (a browser publishing
// directly is one), and reads the upstreams of those. An agent also reads each exposure it covers on a relay that
// publishes stats (the plan's `observer` (src/plan/plan.ts)), to watch whether the relay has it. An exposure with no pinned publisher is published by the agent
// the configuration builders choose (src/configuration/plan/helpers.ts): the active agent whose gateway its upstream is
// on, as a MoQ copy of a camera's exposure there follows it. Nothing else is published. An output's agent
// (src/db/schemas/outputs.ts) also reads, to play in OBS, what the show it follows places (`placedStreams`, resolved
// from the database: src/shows/resolve.ts), or, under `external` control, any of its organisation's streams, but only
// at a gateway it reaches, as a stream's reader is chosen one (`reachable`, src/gateways/delivery.ts); and publishes
// the output's previews.
//
// A stream is read by whatever delivers it (`connectStream`): the reader names the protocols it can play, and is given
// the exposure it should read by the rules in src/gateways/delivery.ts, from where it is (a member's browser on the
// internet, a device on its network) and, for an output's agent, the one gateway its output reads from, if it names one.

/** A stream, by where its connections are made: `organisations/{organisationId}/streams/{streamId}`. */
export interface StreamLocation {
  organisationId: string;
  streamId: string;
}

/** An exposure, by where its connections are made: `organisations/{organisationId}/streams/{streamId}/exposures/{exposureId}`. */
export interface ExposureLocation extends StreamLocation {
  exposureId: string;
}

/** An output's preview, by where its connections are made: `organisations/{organisationId}/outputs/{outputId}/previews/{previewId}`. */
export interface PreviewLocation {
  organisationId: string;
  outputId: string;
  previewId: string;
}

/**
 * What a caller asks for: an action, by the protocols it can send or play, in its order of preference; unchecked
 * against the gateway and delivery. Versions that name one protocol ask by it alone.
 */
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

/** The preview, with its output's device (null for none), if it is visible to the transaction. */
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
  // An exposure's or preview's gateway is checked whenever either changes, so it is there.
  return gateway!;
}

/** The organisation's plan, with the facts it was made from (src/plan): who carries and who watches each delivery. */
async function organisationPlan(organisationId: string) {
  const { facts } = await loadFacts(organisationId);
  return { facts, planned: plan(facts) };
}
type OrganisationPlan = Awaited<ReturnType<typeof organisationPlan>>;

/**
 * Whether the device publishes the exposure: as the plan says it carries it (`carries`, src/plan/plan.ts), which is
 * what its configuration has it publish. Its pinned publisher, or, with none pinned, the agent the plan chose.
 */
async function publishes(device: AuthenticatedDevice, location: ExposureLocation, exposure: VisibleExposure) {
  const { planned } = await organisationPlan(location.organisationId);
  const leg = legInto(planned, exposure.id);
  return leg !== undefined && carries(leg, device.id, exposure.publisherDeviceId !== null);
}

/** Whether the device is pinned to publish an exposure of the stream that is fed by this one. */
function publishesFrom({ facts }: OrganisationPlan, deviceId: string, location: ExposureLocation) {
  const stream = facts.streams.find(candidate => candidate.id === location.streamId);
  const fed = stream?.deliveries.filter(delivery => delivery.feedDeliveryId === location.exposureId) ?? [];
  return fed.some(delivery => delivery.pinnedDeviceId === deviceId);
}

/** Whether the plan has the device watch the exposure on its relay (`watches`, src/plan/plan.ts). */
function covers({ planned }: OrganisationPlan, deviceId: string, location: ExposureLocation) {
  const leg = legInto(planned, location.exposureId);
  return leg !== undefined && watches(leg, deviceId);
}

/** The network of a delivery's gateway: null for a built-in one, on the internet. Trusted code. */
async function selectGatewayNetwork(gatewayId: string) {
  if (isBuiltinGateway(gatewayId)) return null;
  const db = useDB({ trusted: true });
  const [gateway] = await db.select({ networkId: gateways.networkId }).from(gateways).where(eq(gateways.id, gatewayId));
  return gateway?.networkId ?? null;
}

/**
 * Whether the device may read the exposure: an upstream of one it publishes, one it covers on its relay, or one of a
 * stream its output plays at a gateway it reaches, and its output's input gateway when that names one, as
 * `connectStream` would choose for it: never one on another network, whose LAN address it could not reach anyway.
 */
async function reads(device: AuthenticatedDevice, location: ExposureLocation, exposure: VisibleExposure) {
  const loaded = await organisationPlan(location.organisationId);
  if (publishesFrom(loaded, device.id, location)) return true;
  if (covers(loaded, device.id, location)) return true;
  if (!(await outputReads(device.id, location))) return false;
  const reader = await deviceReader(device, []);
  const networkId = await selectGatewayNetwork(exposure.gatewayId);
  return reachable({ gatewayId: exposure.gatewayId, networkId }, reader);
}

/**
 * Whether the device runs one of the stream's organisation's outputs, and that output may play it: under `external`
 * control any of the organisation's streams, as whatever drives its OBS chooses; under `show` control, what the show
 * it follows places, as its state resolves now, and nothing while it follows none. Trusted code.
 */
async function outputReads(deviceId: string, location: StreamLocation) {
  const output = await selectDeviceOutput(deviceId);
  if (output?.organisationId !== location.organisationId) return false;
  if (output.control === 'external') return true;
  if (output.showId === null) return false;
  const facts = await readShowFacts({ showId: output.showId, organisationId: output.organisationId });
  if (facts === undefined) return false;
  return placedStreams(resolveShow(facts)).includes(location.streamId);
}

/** What the caller may connect to, decided in the transaction: `not_found` if it cannot see the exposure, `forbidden` if `allowed` refuses. */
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

/**
 * Whether a delivery has made sizes (`selectMadeSizes`), read as trusted code, outside the caller's transaction: no
 * secret of the exposure's, whose connection the caller has been allowed, but its stream's source camera may be one
 * the caller cannot see (a member without the cameras role), whose sizes would all read as made.
 */
async function hasMadeSizes(organisationId: string, exposureId: string): Promise<boolean> {
  const made = await trustedTransaction(() => selectMadeSizes(organisationId, exposureId), {
    name: 'exposure.made_sizes'
  });
  return made.length > 0;
}

/** The protocols the gateway has a server registered for now, as the transaction sees them (`selectRegisteredProtocols`). */
async function selectGatewayProtocols(organisationId: string, gatewayId: string): Promise<ReadonlySet<string>> {
  if (isBuiltinGateway(gatewayId)) return new Set();
  const registered = await selectRegisteredProtocols(organisationId);
  return registered.get(gatewayId) ?? new Set();
}

/** What the caller may connect to, decided in the transaction: `not_found` if it cannot see the preview, `forbidden` if `allowed` refuses. */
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

/**
 * What the caller may connect to of a preview. A member decides in their request session, and only reads. A device is
 * decided by trusted code, and only publishes, and only the agent the preview's output runs on.
 */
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

/** What a caller connects to: a delivery at its gateway, for the caller, and the protocols it has servers for now. */
interface ConnectionTarget extends Pick<RequestedConnection, 'organisationId' | 'subject' | 'delivery'> {
  gateway: Awaited<ReturnType<typeof selectGateway>>;
  registered: ReadonlySet<string>;
}

/**
 * The connection details from the delivery's gateway's provider, by the first protocol the caller asked that the
 * gateway speaks for the action, preferring one it serves now (`negotiate`, src/gateways/provider.ts):
 * `unsupported_gateway` for a kind without a provider, `unsupported_protocol` when it speaks none of them, and the
 * provider's own refusals.
 */
function connectTarget(target: ConnectionTarget, ask: ConnectionAsk): Promise<ConnectionDetails> {
  const { gateway, registered, ...delivered } = target;
  const provider = gatewayProvider(gateway.id, gateway.kind);
  return provider.connect({ ...delivered, gatewayId: gateway.id, ...ask }, gateway.settings, registered);
}

/** Connect the caller to an exposure, as `connectTarget` does. */
export async function connectExposure(location: ExposureLocation, ask: ConnectionAsk): Promise<ConnectionDetails> {
  const target = await callerConnection(location, ask.action);
  const made = await hasMadeSizes(location.organisationId, target.delivery.id);
  return connectTarget({ ...target, delivery: { ...target.delivery, made } }, ask);
}

/** What a reader asks of a stream: the protocols it can play, in its order of preference. */
export interface StreamAsk {
  protocols: string[];
}

/** A gateway as a delivery candidate's connection is made at it: what `selectGateway` reads. */
type CandidateGateway = Awaited<ReturnType<typeof selectGateway>>;

/** A candidate's gateway, with the protocols it has a server registered for now. */
interface RegisteredGateway extends CandidateGateway {
  registered: ReadonlySet<string>;
}

/**
 * The stream's exposures as delivery candidates (src/gateways/delivery.ts), as the transaction sees them, with the
 * gateways they are at, and whether the stream is pushed (it has no source of its own).
 */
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
    // An exposure's gateway is checked whenever either changes, so it is there; a kind with no provider is unread.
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

/**
 * The protocols a gateway is read by that it has a server for now (`servedProtocols`): a MediaMTX gateway's only those
 * its agent registered, or its settings override, so a reader is never handed one to be refused `gateway_unavailable`.
 * None for a kind with no provider.
 */
function egressOf(gateway: CandidateGateway, registered: ReadonlySet<string>): Protocol[] {
  try {
    const provider = gatewayProvider(gateway.id, gateway.kind);
    return servedProtocols(provider, 'egress', registered, gateway.settings);
  } catch {
    return [];
  }
}

/** Where an output's agent reads from: its device's network, and the one gateway its output reads from, if any. */
const READER_COLUMNS = { networkId: devices.networkId, inputGatewayId: outputs.inputGatewayId };

/** Where a device is, and the gateway its output reads from: trusted code. */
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

/**
 * The candidates, each read only by the protocols its gateway says it can be read by now (`playable`), for a gateway
 * whose readable protocols depend on how the delivery is published. Asked outside any transaction, as liveness is: a
 * gateway that cannot say leaves its candidates as they were.
 */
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

/** How a gateway says what each delivery can be read by: none for one whose deliveries are read by all it serves. */
function playableOf(gatewayId: string, kind: string) {
  try {
    return gatewayProvider(gatewayId, kind).playable;
  } catch {
    return undefined;
  }
}

/**
 * The candidates, each with whether its gateway says it is live now, for a pushed stream with more than one: its
 * chains stand whether or not anyone publishes them (a phone by MoQ one day, by WebRTC the next), so the one being
 * published is the one to read. Asked outside any transaction, since it waits on the gateways; a camera's are left as
 * they are.
 */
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

/**
 * Which of a stream's deliveries the caller may read from, and where it is, by the rules in src/gateways/delivery.ts.
 * A member reads in their request session, so row-level security decides visibility (`not_found`), from the internet.
 * A device reads as trusted code, from its own network and the internet, only as the agent of one of the stream's
 * organisation's outputs that may play it (`forbidden` otherwise), and only from its output's input gateway when that
 * names one.
 */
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
  const delivery = {
    id: candidate.exposureId,
    made: await hasMadeSizes(location.organisationId, candidate.exposureId)
  };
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
