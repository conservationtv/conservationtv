import { createHash } from 'node:crypto';
import { placeOf, ServeDutiesRule, type ServedPlace } from '@conservationtv/duties';
import { deviceSubject } from '@conservationtv/reports';
import type {
  CameraProbe,
  PlannedDeliveryPublisher,
  PlannedPreviewPath,
  RelaysConfiguration,
  ServedPath,
  StatsConnect
} from '../configuration/plan/types.ts';
import type { StatsPage } from '../gateways/provider.ts';
import type { DeliveryFact, Facts } from './facts.ts';
import { agentPlan } from './duties.ts';
import { hostedGateways, type Duty, type Plan } from './plan.ts';

// An agent's part of the plan (src/plan/plan.ts), as `deviceConfiguration.get` hands it over: the legs it carries or
// holds, said as what it runs. Pure, from the plan and the facts it was made from, with the two secrets an agent is
// told (the digest of each pushed stream's key, and where a relay's stats page is) given beside them.
//
// What an agent does with a leg it has depends on where the leg arrives:
//
//   held   at the gateway it runs: a path there, pulled from the camera, read from the feed's path, or pushed to by
//          the stream's publisher;
//   sent   to another gateway: a publisher, reading the feed's path, or a path of its own pulling the camera.
//
// The names here (paths, publishers, probes) are the released configuration's, which agents in the field read. The
// plan itself knows none of them.

/** Where a delivery is on the gateway that holds it, as the agent running it names the path. */
export const pathOf = placeOf;

/**
 * The revision of what admits a stream's deliveries, as a publisher is told it: a digest of its key's digest, for a
 * stream with a key, so it changes when the key is replaced or removed and says nothing of the key; `none` for one
 * with no key, as every stream with a source of its own is.
 */
export function credentialsRevision(keySha256: string | undefined): string {
  if (keySha256 === undefined) return 'none';
  return createHash('sha256').update(`credentials:${keySha256}`).digest('hex').slice(0, 16);
}

/** What an agent that runs a gateway is told of it. */
export interface ProjectedGateway {
  gatewayId: string;
  /** What the plan has it do, in the plan's words: what `paths` and `publishers` say the released way. */
  duties: Duty[];
  paths: ServedPath[];
  publishers: PlannedDeliveryPublisher[];
  /** The gateways it publishes to whose relays publish stats, each once: what configurations before version 4 follow. */
  stats: StatsConnect[];
  probes: CameraProbe[];
  previews: PlannedPreviewPath[];
}

/**
 * The gateway the agent runs and what it does there: undefined for an agent that runs none. `keyDigests` is the digest
 * of each pushed stream's key, by stream.
 */
export function projectGateway(
  planned: Plan,
  facts: Facts,
  agentId: string,
  keyDigests: ReadonlyMap<string, string>
): ProjectedGateway | undefined {
  const gatewayId = hostedGateways(facts).get(agentId);
  if (gatewayId === undefined) return undefined;

  // What the agent does, as the plan says it (src/plan/duties.ts), and what its gateway serves to do it
  // (`agent.serve`, @conservationtv/duties), said as the released configurations name them: a path for each place,
  // and a publisher for each sending, reading the path of the place it reads.
  const { duties } = agentPlan(planned, facts, agentId);
  const { places, sendings } = ServeDutiesRule({ duties });
  const accepts = new Map(duties.map(duty => [duty.deliveryId, duty.accepts]));
  const sourceOf = ({ source, streamId }: ServedPlace): ServedPath['source'] => {
    if (source.kind === 'camera') return { cameraId: source.cameraId };
    if (source.kind === 'place') return { path: source.name };
    return { push: { keySha256: keyDigests.get(streamId) ?? null } };
  };
  const paths: ServedPath[] = places.map(place => ({
    name: place.name,
    exposureId: place.deliveryId,
    source: sourceOf(place)
  }));
  const publishers: PlannedDeliveryPublisher[] = sendings.map(sending => ({
    exposureId: sending.deliveryId,
    gatewayId: sending.gatewayId,
    connect: {
      id: facts.organisationId,
      streamId: sending.streamId,
      exposureId: sending.deliveryId,
      action: 'publish'
    },
    path: sending.reads,
    credentials: credentialsRevision(keyDigests.get(sending.streamId)),
    ingest: accepts.get(sending.deliveryId) ?? []
  }));

  const published = new Set(publishers.map(publisher => publisher.exposureId));
  const watchedByStats = new Set(
    facts.gateways.filter(gateway => gateway.record.observed === 'stats').map(gateway => gateway.id)
  );
  const publishedTo = facts.streams
    .flatMap(stream => stream.deliveries)
    .filter(delivery => published.has(delivery.id) && watchedByStats.has(delivery.gatewayId))
    .map(delivery => delivery.gatewayId);
  const stats = [...new Set(publishedTo)].map(id => ({ id: facts.organisationId, gatewayId: id }));

  const previews = facts.outputs
    .flatMap(output => output.previews)
    .filter(preview => preview.gatewayId === gatewayId)
    .map(preview => ({ name: pathOf(preview.id), previewId: preview.id }));

  return { gatewayId, duties, paths, publishers, stats, probes: probesOf(facts, agentId, gatewayId), previews };
}

/**
 * Whether a delivery is the agent's business, so its stream's camera is: one at the gateway it runs unless pinned to
 * another device, one pinned to it, or an unpinned copy of one at its gateway.
 */
function concerns(delivery: DeliveryFact, feed: DeliveryFact | undefined, agentId: string, gatewayId: string): boolean {
  const pinned = delivery.pinnedDeviceId;
  if (pinned === agentId) return true;
  if (pinned !== null) return false;
  return delivery.gatewayId === gatewayId || feed?.gatewayId === gatewayId;
}

/**
 * Each camera the agent's streams come from, to probe as it is itself: only while it is switched on, and each once,
 * however many streams it is the source of.
 */
function probesOf(facts: Facts, agentId: string, gatewayId: string): CameraProbe[] {
  const probes = new Map<string, CameraProbe>();
  for (const stream of facts.streams) {
    if (stream.origin.kind !== 'camera' || !stream.origin.enabled) continue;
    const deliveries = new Map(stream.deliveries.map(delivery => [delivery.id, delivery]));
    const feedOf = (delivery: DeliveryFact) =>
      delivery.feedDeliveryId === null ? undefined : deliveries.get(delivery.feedDeliveryId);
    if (!stream.deliveries.some(delivery => concerns(delivery, feedOf(delivery), agentId, gatewayId))) continue;
    const subjectId = deviceSubject(stream.origin.deviceId);
    probes.set(subjectId, { subjectId, cameraId: stream.origin.deviceId });
  }
  return [...probes.values()];
}

/**
 * What the agent watches on relays: each delivery it observes that is watched by its relays' stats or a stats page.
 * The stats of each such gateway, once; each delivery it observes there but does not publish, to watch on the relay;
 * and, for one on a relay with a stats page, the page to poll. Undefined for an agent that observes nothing there.
 */
export function projectRelays(
  planned: Plan,
  facts: Facts,
  agentId: string,
  published: ReadonlySet<string>,
  pages: ReadonlyMap<string, StatsPage>
): RelaysConfiguration | undefined {
  const observed = planned.legs
    .filter(leg => leg.signal.kind === 'stream' && leg.observer.agentId === agentId)
    .filter(leg => leg.observer.means === 'stats' || leg.observer.means === 'statsPage')
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (observed.length === 0) return undefined;

  const followed = observed.filter(leg => leg.observer.means === 'stats');
  const gatewayIds = [...new Set(followed.map(leg => leg.gatewayId))];
  const stats = gatewayIds.map(gatewayId => ({ id: facts.organisationId, gatewayId }));
  const watched = followed
    .filter(leg => !published.has(leg.id))
    .map(leg => ({
      exposureId: leg.id,
      connect: {
        id: facts.organisationId,
        streamId: leg.signal.id,
        exposureId: leg.id,
        action: 'read' as const,
        protocol: 'moq' as const
      }
    }));
  const polled = observed.flatMap(leg => {
    const page = pages.get(leg.gatewayId);
    return leg.observer.means !== 'statsPage' || page === undefined ? [] : [{ exposureId: leg.id, ...page }];
  });
  return { stats, watched, ...(polled.length > 0 && { pages: polled }) };
}
