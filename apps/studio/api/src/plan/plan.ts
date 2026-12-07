import { createHash } from 'node:crypto';
import type { DeliveryFact, Facts, GatewayFact, OutputFact, StreamFact } from './facts.ts';
import { recording } from '@conservationtv/rules';
import {
  CarrierRule,
  FeedReasonsRule,
  FitReasonsRule,
  HeldRule,
  ObserverRule,
  OriginReasonsRule,
  PlaceReasonsRule,
  ProgrammeReasonsRule,
  carryingAgent,
  handledBy
} from './rules.ts';
import type { Leg, LegSource, Plan, Reason, SignalRef } from './schemas.ts';

export { handledBy };

export type * from './schemas.ts';

export function hostedGateways(facts: Facts): Map<string, string> {
  const hosted = new Map<string, string>();
  for (const agent of facts.agents.filter(candidate => candidate.active)) {
    const onNetwork = facts.gateways.filter(gateway => gateway.networkId === agent.networkId);
    const gateway = onNetwork.find(candidate => candidate.record.host === 'agent');
    if (gateway !== undefined) hosted.set(agent.id, gateway.id);
  }
  return hosted;
}

interface Lookups {
  gateways: Map<string, GatewayFact>;
  hosted: Map<string, string>;
  hosts: Map<string, string>;
  agentIds: Set<string>;
  cameraIds: Set<string>;
  fallback: string | null;
  holders: Map<string, string>;
}

function oldestFirst(facts: Facts): DeliveryFact[] {
  const deliveries = facts.streams.flatMap(stream => stream.deliveries);
  const made = deliveries.filter(delivery => delivery.proposed !== true);
  const proposed = deliveries.filter(delivery => delivery.proposed === true);
  return [...made.toSorted((a, b) => a.id.localeCompare(b.id)), ...proposed];
}

function lookups(facts: Facts): Lookups {
  const hosted = hostedGateways(facts);
  const single = new Set(
    facts.gateways.filter(gateway => gateway.record.capacity === 'one').map(gateway => gateway.id)
  );
  const holders = new Map<string, string>();
  for (const delivery of oldestFirst(facts)) {
    if (single.has(delivery.gatewayId) && !holders.has(delivery.gatewayId))
      holders.set(delivery.gatewayId, delivery.id);
  }
  return {
    holders,
    gateways: new Map(facts.gateways.map(gateway => [gateway.id, gateway])),
    hosted,
    hosts: new Map([...hosted].map(([agentId, gatewayId]) => [gatewayId, agentId])),
    agentIds: new Set(facts.agents.map(agent => agent.id)),
    cameraIds: new Set(facts.cameraIds),
    fallback: facts.agents.find(agent => agent.active)?.id ?? null
  };
}

export function plan(facts: Facts): Plan {
  const found = lookups(facts);
  const streams = facts.streams.flatMap(stream => streamLegs(stream, found));
  const programmes = facts.outputs.flatMap(output => programmeLegs(output, found));
  const legs = [...streams, ...programmes];
  const revision = createHash('sha256').update(JSON.stringify(legs)).digest('hex').slice(0, 16);
  return { organisationId: facts.organisationId, revision, legs };
}

interface Planning {
  stream: StreamFact;
  delivery: DeliveryFact;
  feed: Leg | null;
  found: Lookups;
}

function sourceOf(stream: StreamFact, delivery: DeliveryFact): LegSource {
  if (delivery.feedDeliveryId !== null) return { kind: 'delivery', id: delivery.feedDeliveryId };
  if (stream.origin.kind === 'camera') return { kind: 'camera', id: stream.origin.deviceId };
  return { kind: 'publisher', id: null };
}

function sourceReasons({ stream, delivery, feed, found }: Planning, carrierAgentId: string | null): Reason[] {
  if (delivery.feedDeliveryId !== null) {
    const feedGateway = feed === null ? undefined : found.gateways.get(feed.gatewayId);
    const feedSendsOn = feedGateway?.record.capacity !== 'one';
    return FeedReasonsRule({ feedId: delivery.feedDeliveryId, feed, feedSendsOn, carrierAgentId });
  }
  const { origin } = stream;
  const camera = origin.kind === 'camera' ? origin : undefined;
  return OriginReasonsRule({
    origin: origin.kind,
    cameraId: camera?.deviceId ?? null,
    cameraOn: camera?.enabled ?? false,
    carrierAgentId
  });
}

function fitReasons({ stream, delivery, found }: Planning): Reason[] {
  const pinned = delivery.pinnedDeviceId;
  const fromPublisher = stream.origin.kind === 'publisher' && delivery.feedDeliveryId === null;
  const copied = delivery.feedDeliveryId !== null;
  return FitReasonsRule({
    gatewayId: delivery.gatewayId,
    publishersOnly: found.gateways.get(delivery.gatewayId)?.record.capacity === 'one',
    publishedOrCopied: (fromPublisher || copied) && pinned === null,
    pinnedCameraId: pinned !== null && found.cameraIds.has(pinned) ? pinned : null
  });
}

function unfinishedLeg(stream: StreamFact, delivery: DeliveryFact, found: Lookups): Leg {
  return {
    id: delivery.id,
    signal: { kind: 'stream', id: stream.id },
    from: sourceOf(stream, delivery),
    gatewayId: delivery.gatewayId,
    carrier: null,
    hostAgentId: found.hosts.get(delivery.gatewayId) ?? null,
    held: false,
    accepts: [...(found.gateways.get(delivery.gatewayId)?.record.accepts ?? [])],
    runs: false,
    reasons: [],
    observer: { means: 'none', agentId: null },
    decisions: []
  };
}

function finish(leg: Leg, planning: Planning): void {
  const { stream, delivery, feed, found } = planning;
  const gateway = found.gateways.get(delivery.gatewayId);
  const { hostAgentId, gatewayId } = leg;
  const pinned = delivery.pinnedDeviceId;
  const { decisions } = recording(() => {
    leg.carrier = CarrierRule({
      pinned: pinned === null ? null : { deviceId: pinned, isAgent: found.agentIds.has(pinned) },
      fedByDelivery: delivery.feedDeliveryId !== null,
      feed,
      origin: stream.origin.kind,
      hostAgentId
    });
    const { carrier } = leg;
    const agentId = carryingAgent(carrier);
    const carrierRunsGateway = agentId !== null && found.hosted.has(agentId);
    leg.held = HeldRule({ carrier, hostAgentId });
    leg.observer = ObserverRule({
      observed: gateway?.record.observed ?? 'none',
      hostAgentId,
      carrier,
      carrierRunsGateway,
      fallbackAgentId: found.fallback
    });
    const placed = PlaceReasonsRule({
      gatewayId,
      gatewayThere: gateway !== undefined,
      gatewayAccepts: (gateway?.record.accepts.length ?? 0) > 0,
      heldByAnother: (found.holders.get(gatewayId) ?? leg.id) !== leg.id,
      carrier,
      carrierRunsGateway,
      held: leg.held
    });
    leg.reasons = [...placed, ...fitReasons(planning), ...sourceReasons(planning, agentId)];
  });
  leg.runs = leg.reasons.length === 0;
  leg.decisions = decisions;
}

function streamLegs(stream: StreamFact, found: Lookups): Leg[] {
  const deliveries = new Map(stream.deliveries.map(delivery => [delivery.id, delivery]));
  const planned = new Map<string, Leg>();
  const legs: Leg[] = [];

  const legOf = (delivery: DeliveryFact): Leg => {
    const done = planned.get(delivery.id);
    if (done !== undefined) return done;
    const leg = unfinishedLeg(stream, delivery, found);
    planned.set(delivery.id, leg);
    const feedDelivery = delivery.feedDeliveryId === null ? undefined : deliveries.get(delivery.feedDeliveryId);
    finish(leg, { stream, delivery, feed: feedDelivery === undefined ? null : legOf(feedDelivery), found });
    legs.push(leg);
    return leg;
  };

  for (const delivery of stream.deliveries) legOf(delivery);
  return legs;
}

type ProgrammeLeg = Pick<Leg, 'signal' | 'from' | 'carrier' | 'observer' | 'held'>;

function programmeLegs(output: OutputFact, found: Lookups): Leg[] {
  const { id: outputId, agentId } = output;
  const shared: ProgrammeLeg = {
    signal: { kind: 'programme', id: outputId },
    from: { kind: 'programme', id: outputId },
    carrier: agentId === null ? null : { kind: 'agent', id: agentId },
    observer: { means: 'carrier', agentId },
    held: false
  };
  const previews = output.previews.map((preview): Leg => {
    const { gatewayId } = preview;
    const gateway = found.gateways.get(gatewayId);
    const accepts = [...(gateway?.record.accepts ?? [])];
    const publishersOnly = gateway?.record.capacity === 'one';
    const standing = {
      gatewayId,
      gatewayThere: gateway !== undefined,
      gatewayAccepts: accepts.length > 0,
      publishersOnly
    };
    const { result: reasons, decisions } = recording(() =>
      ProgrammeReasonsRule({ outputId, agentId, to: 'gateway', ...standing })
    );
    const arriving = { id: preview.id, gatewayId, hostAgentId: found.hosts.get(gatewayId) ?? null, accepts };
    return { ...shared, ...arriving, runs: reasons.length === 0, reasons, decisions };
  });
  const on = output.forwards.filter(forward => forward.enabled);
  const forwards = on.map((forward): Leg => {
    const standing = { gatewayId: forward.channelId, gatewayThere: true, gatewayAccepts: true, publishersOnly: false };
    const { result: reasons, decisions } = recording(() =>
      ProgrammeReasonsRule({ outputId, agentId, to: 'channel', ...standing })
    );
    const sent = { id: forward.id, gatewayId: forward.channelId, hostAgentId: null, accepts: [] };
    return { ...shared, ...sent, runs: reasons.length === 0, reasons, decisions };
  });
  return [...previews, ...forwards];
}

/** The legs of one signal, in the plan's order. */
export function legsOf(planned: Plan, signal: SignalRef): Leg[] {
  return planned.legs.filter(leg => leg.signal.kind === signal.kind && leg.signal.id === signal.id);
}

/** The leg into a delivery, by the delivery's ID. */
export function legInto(planned: Plan, deliveryId: string): Leg | undefined {
  return planned.legs.find(leg => leg.id === deliveryId);
}

/**
 * Whether the device carries the leg, so may be given what publishes it: the device pinned to it, whatever stands in
 * its way, as a browser publishing straight to a relay is; or the agent the plan chose, while the leg runs and is sent
 * somewhere. An agent needs nothing to publish to the gateway it runs.
 */
export function carries(leg: Leg, deviceId: string, pinned: boolean): boolean {
  if (leg.carrier === null || leg.carrier.id !== deviceId) return false;
  return pinned || (leg.runs && !leg.held);
}

/** Whether the agent watches the leg's delivery on a relay: by the relay's stats, or its stats page. */
export function watches(leg: Leg, agentId: string): boolean {
  if (leg.observer.agentId !== agentId) return false;
  return leg.observer.means === 'stats' || leg.observer.means === 'statsPage';
}
