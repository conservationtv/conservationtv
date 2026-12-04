import { createHash } from 'node:crypto';
import type { DeliveryFact, Facts, GatewayFact, OutputFact, StreamFact } from './facts.ts';
import type { Carrier, Leg, LegSource, Observer, Plan, Reason, ReasonCode, SignalRef } from './schemas.ts';

export type * from './schemas.ts';

// The plan: every movement of every signal in an organisation, and why each one that cannot run cannot. Pure: made
// from the facts alone (src/plan/facts.ts), with no database, environment, clock or kind of gateway in it, so the same
// facts make the same plan, and it is tested as a function (test/plan). Everything that asks who carries a delivery,
// who watches it, or what an agent should be running reads the plan: an agent's configuration is the plan's legs that
// are its own (src/plan/project.ts), a connection is admitted by the leg it is for (src/gateways/connect.ts), and the
// studio draws it as it is (`organisations.plan.get`).
//
// A signal is a stream, or an output's programme. A delivery is a signal at a gateway. A leg is one movement into a
// delivery: from the signal's origin or another delivery, by a carrier, watched by an observer.
//
//   carrier   who moves it. A pinned device, if one was pinned. A publisher's stream with nothing feeding it is carried
//             by whoever publishes it (`external`): a person's browser, an encoder, a backpack. A camera's is carried
//             by the agent running the gateway it arrives at. A copy follows what it copies: the agent running the
//             gateway it is fed from, before the one running the gateway it arrives at, and of the two the first that
//             has the feed itself. A programme is carried by its output's agent. Nobody, otherwise.
//   held      whether it arrives at a gateway its carrier runs, or one its publisher pushes to that an agent runs,
//             where it is served, rather than being sent on to someone else's.
//   runs      whether anything stops it: each reason says what.
//   observer  who reports whether it is arriving. The agent running its gateway, for a gateway watched that way. For
//             one watched by its relays' stats or a stats page: the agent carrying it, when that agent runs a gateway,
//             and otherwise the organisation's oldest active agent, chosen from the facts alone so every agent works
//             it out the same. Nobody, for a gateway nothing can watch.

/** The gateway each active agent runs: the oldest of those on its network that an agent runs at all. */
export function hostedGateways(facts: Facts): Map<string, string> {
  const hosted = new Map<string, string>();
  for (const agent of facts.agents.filter(candidate => candidate.active)) {
    const onNetwork = facts.gateways.filter(gateway => gateway.networkId === agent.networkId);
    const gateway = onNetwork.find(candidate => candidate.record.host === 'agent');
    if (gateway !== undefined) hosted.set(agent.id, gateway.id);
  }
  return hosted;
}

/** What planning looks things up in, worked out once. */
interface Lookups {
  gateways: Map<string, GatewayFact>;
  /** The gateway each active agent runs, by agent. */
  hosted: Map<string, string>;
  /** The agent running each gateway that one runs, by gateway. */
  hosts: Map<string, string>;
  agentIds: Set<string>;
  /** The organisation's oldest active agent: who watches what nobody else is placed to. */
  fallback: string | null;
}

function lookups(facts: Facts): Lookups {
  const hosted = hostedGateways(facts);
  return {
    gateways: new Map(facts.gateways.map(gateway => [gateway.id, gateway])),
    hosted,
    hosts: new Map([...hosted].map(([agentId, gatewayId]) => [gatewayId, agentId])),
    agentIds: new Set(facts.agents.map(agent => agent.id)),
    fallback: facts.agents.find(agent => agent.active)?.id ?? null
  };
}

/** The plan of an organisation's topology. */
export function plan(facts: Facts): Plan {
  const found = lookups(facts);
  const streams = facts.streams.flatMap(stream => streamLegs(stream, found));
  const programmes = facts.outputs.flatMap(output => programmeLegs(output, found));
  const legs = [...streams, ...programmes];
  const revision = createHash('sha256').update(JSON.stringify(legs)).digest('hex').slice(0, 16);
  return { organisationId: facts.organisationId, revision, legs };
}

const reason = (code: ReasonCode, about: string | null = null): Reason => ({ code, about });
const byAgent = (id: string): Carrier => ({ kind: 'agent', id });
const EXTERNAL: Carrier = { kind: 'external', id: null };

/** The agent carrying a leg: null for one a device or someone outside carries, or nobody does. */
function carryingAgent(leg: Leg): string | null {
  return leg.carrier?.kind === 'agent' ? leg.carrier.id : null;
}

/** Whether the agent has the leg's signal itself: it carries the leg, or holds what a publisher pushes. */
export function handledBy(leg: Leg, agentId: string): boolean {
  if (leg.carrier?.kind === 'agent') return leg.carrier.id === agentId;
  return leg.carrier?.kind === 'external' && leg.held && leg.hostAgentId === agentId;
}

/** A stream's delivery being planned, with what it is looked up against. */
interface Planning {
  stream: StreamFact;
  delivery: DeliveryFact;
  /** The leg into what feeds it: undefined for one fed by the stream's origin, or by a delivery that is not there. */
  feed: Leg | undefined;
  found: Lookups;
}

/** Who carries a delivery a device was pinned to: that device, or, pushed to the gateway it runs, its publisher. */
function pinnedCarrier({ stream, delivery, found }: Planning, pinned: string): Carrier {
  const pushed = stream.origin.kind === 'publisher' && delivery.feedDeliveryId === null;
  if (pushed && pinned === found.hosts.get(delivery.gatewayId)) return EXTERNAL;
  return found.agentIds.has(pinned) ? byAgent(pinned) : { kind: 'device', id: pinned };
}

/**
 * Who carries a copy: the agent running the gateway it is fed from, before the one running the gateway it arrives at;
 * of the two, the first that has the feed itself.
 */
function copyCarrier({ delivery, feed, found }: Planning): Carrier | null {
  const feeder = feed === undefined ? undefined : found.hosts.get(feed.gatewayId);
  const candidates = [feeder, found.hosts.get(delivery.gatewayId)].filter(agentId => agentId !== undefined);
  const having = candidates.find(agentId => feed?.runs === true && handledBy(feed, agentId));
  const chosen = having ?? candidates[0];
  return chosen === undefined ? null : byAgent(chosen);
}

/** Who carries a stream's delivery, by the rule above. */
function carrierOf(planning: Planning): Carrier | null {
  const { stream, delivery, found } = planning;
  if (delivery.pinnedDeviceId !== null) return pinnedCarrier(planning, delivery.pinnedDeviceId);
  if (delivery.feedDeliveryId !== null) return copyCarrier(planning);
  // What a publisher pushes is the publisher's to carry, wherever it lands; a camera is pulled by the gateway's agent.
  if (stream.origin.kind === 'publisher') return EXTERNAL;
  const host = found.hosts.get(delivery.gatewayId);
  return host === undefined ? null : byAgent(host);
}

function sourceOf(stream: StreamFact, delivery: DeliveryFact): LegSource {
  if (delivery.feedDeliveryId !== null) return { kind: 'delivery', id: delivery.feedDeliveryId };
  if (stream.origin.kind === 'camera') return { kind: 'camera', id: stream.origin.deviceId };
  return { kind: 'publisher', id: null };
}

/** Who reports whether a delivery is arriving, by the rule above. */
function observerOf(gateway: GatewayFact | undefined, leg: Leg, found: Lookups): Observer {
  const means = gateway?.record.observed ?? 'none';
  if (means === 'none') return { means, agentId: null };
  if (means === 'hostAgent') return { means, agentId: leg.hostAgentId };
  const agentId = carryingAgent(leg);
  const carrying = agentId !== null && found.hosted.has(agentId) ? agentId : null;
  return { means, agentId: carrying ?? found.fallback };
}

/** Why a leg fed by another delivery cannot be: the feed is not there, does not run, or is not its carrier's to read. */
function feedReasons(feedId: string, feed: Leg | undefined, agentId: string | null): Reason[] {
  if (feed === undefined) return [reason('feed_missing', feedId)];
  if (agentId === null) return [];
  // An agent sends on only what it has itself: what it carries, or what is pushed to the gateway it runs.
  if (!handledBy(feed, agentId)) return [reason('feed_carried_elsewhere', feedId)];
  return feed.runs ? [] : [reason('feed_not_running', feedId)];
}

/** Why the leg's start stops it: its feed, its camera, or a publisher's stream an agent was pinned to send. */
function sourceReasons({ stream, delivery, feed }: Planning, agentId: string | null): Reason[] {
  if (delivery.feedDeliveryId !== null) return feedReasons(delivery.feedDeliveryId, feed, agentId);
  if (stream.origin.kind === 'camera') {
    return stream.origin.enabled ? [] : [reason('camera_off', stream.origin.deviceId)];
  }
  // Only the agent running the gateway a publisher pushes to takes what it pushes, and it is not its carrier.
  return agentId === null ? [] : [reason('publisher_needs_own_gateway', agentId)];
}

/** Why the leg's carrier or its gateway stops it. */
function placeReasons(leg: Leg, gateway: GatewayFact | undefined, found: Lookups): Reason[] {
  const reasons: Reason[] = [];
  const agentId = carryingAgent(leg);
  if (gateway === undefined) reasons.push(reason('gateway_missing', leg.gatewayId));
  if (leg.carrier === null) reasons.push(reason('no_carrier'));
  if (agentId !== null && !found.hosted.has(agentId)) reasons.push(reason('carrier_runs_no_gateway', agentId));
  const deaf = gateway?.record.accepts.length === 0;
  if (deaf && !leg.held) reasons.push(reason('gateway_accepts_nothing', leg.gatewayId));
  return reasons;
}

/** A leg as it is first made: nobody carrying it yet, and not running. */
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
    observer: { means: 'none', agentId: null }
  };
}

/** Fills in a leg once its feed is planned: its carrier, whether it is held, who watches it, and what stops it. */
function finish(leg: Leg, planning: Planning): void {
  const { delivery, found } = planning;
  const gateway = found.gateways.get(delivery.gatewayId);
  leg.carrier = carrierOf(planning);
  const agentId = carryingAgent(leg);
  const pushedIn = leg.carrier?.kind === 'external';
  leg.held = leg.hostAgentId !== null && (pushedIn || agentId === leg.hostAgentId);
  leg.observer = observerOf(gateway, leg, found);
  leg.reasons = [...placeReasons(leg, gateway, found), ...sourceReasons(planning, agentId)];
  leg.runs = leg.reasons.length === 0;
}

/** A stream's legs: one for each of its deliveries, a delivery's feed before it. */
function streamLegs(stream: StreamFact, found: Lookups): Leg[] {
  const deliveries = new Map(stream.deliveries.map(delivery => [delivery.id, delivery]));
  const planned = new Map<string, Leg>();
  const legs: Leg[] = [];

  // A leg is remembered unfinished before its feed is planned, so a chain that loops meets a leg that does not run
  // rather than never ending.
  const legOf = (delivery: DeliveryFact): Leg => {
    const done = planned.get(delivery.id);
    if (done !== undefined) return done;
    const leg = unfinishedLeg(stream, delivery, found);
    planned.set(delivery.id, leg);
    const feedDelivery = delivery.feedDeliveryId === null ? undefined : deliveries.get(delivery.feedDeliveryId);
    finish(leg, { stream, delivery, feed: feedDelivery && legOf(feedDelivery), found });
    legs.push(leg);
    return leg;
  };

  for (const delivery of stream.deliveries) legOf(delivery);
  return legs;
}

/** What every leg of an output's programme shares: where it starts, and who carries and watches it. */
type ProgrammeLeg = Pick<Leg, 'signal' | 'from' | 'carrier' | 'observer' | 'held'>;

/** Why an output's programme to a gateway cannot be sent there. */
function previewReasons(gateway: GatewayFact | undefined, gatewayId: string): Reason[] {
  if (gateway === undefined) return [reason('gateway_missing', gatewayId)];
  return gateway.record.accepts.length === 0 ? [reason('gateway_accepts_nothing', gatewayId)] : [];
}

/** An output's legs: its programme to each preview's gateway, and to each channel it forwards to that is on. */
function programmeLegs(output: OutputFact, found: Lookups): Leg[] {
  const shared: ProgrammeLeg = {
    signal: { kind: 'programme', id: output.id },
    from: { kind: 'programme', id: output.id },
    carrier: output.agentId === null ? null : byAgent(output.agentId),
    // Whatever goes out of an output is reported by the agent that sends it.
    observer: { means: 'carrier', agentId: output.agentId },
    held: false
  };
  const unmanned = output.agentId === null ? [reason('no_agent', output.id)] : [];
  const previews = output.previews.map((preview): Leg => {
    const gateway = found.gateways.get(preview.gatewayId);
    const reasons = [...unmanned, ...previewReasons(gateway, preview.gatewayId)];
    const hostAgentId = found.hosts.get(preview.gatewayId) ?? null;
    const accepts = [...(gateway?.record.accepts ?? [])];
    return {
      ...shared,
      id: preview.id,
      gatewayId: preview.gatewayId,
      hostAgentId,
      accepts,
      runs: reasons.length === 0,
      reasons
    };
  });
  const on = output.forwards.filter(forward => forward.enabled);
  const forwards = on.map((forward): Leg => {
    const sent = { id: forward.id, gatewayId: forward.channelId, hostAgentId: null, accepts: [] };
    return { ...shared, ...sent, runs: unmanned.length === 0, reasons: [...unmanned] };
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
