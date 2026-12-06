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
  cameraIds: Set<string>;
  /** The organisation's oldest active agent: who watches what nobody else is placed to. */
  fallback: string | null;
  /** The delivery that has the place at each gateway that holds one at a time: the oldest there, of any stream. */
  holders: Map<string, string>;
}

/**
 * Every delivery, oldest first, whichever stream it belongs to. IDs are made in time order, so a delivery's ID is its
 * age; the facts' own order is by stream, which would let an old stream's new delivery pass a newer stream's old one.
 * A proposed delivery has no ID of its own yet and is newer than all that are made.
 */
function oldestFirst(facts: Facts): DeliveryFact[] {
  const deliveries = facts.streams.flatMap(stream => stream.deliveries);
  const made = deliveries.filter(delivery => delivery.proposed !== true);
  const proposed = deliveries.filter(delivery => delivery.proposed === true);
  return [...made.toSorted((a, b) => a.id.localeCompare(b.id)), ...proposed];
}

function lookups(facts: Facts): Lookups {
  // Beside the plain lookups: who has the place at each gateway that holds one delivery at a time, the oldest there.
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

/** The plan of an organisation's topology. */
export function plan(facts: Facts): Plan {
  const found = lookups(facts);
  const streams = facts.streams.flatMap(stream => streamLegs(stream, found));
  const programmes = facts.outputs.flatMap(output => programmeLegs(output, found));
  const legs = [...streams, ...programmes];
  const revision = createHash('sha256').update(JSON.stringify(legs)).digest('hex').slice(0, 16);
  return { organisationId: facts.organisationId, revision, legs };
}

/** A stream's delivery being planned, with what it is looked up against. */
interface Planning {
  stream: StreamFact;
  delivery: DeliveryFact;
  /** The leg into what feeds it: null for one fed by the stream's origin, or by a delivery that is not there. */
  feed: Leg | null;
  found: Lookups;
}

function sourceOf(stream: StreamFact, delivery: DeliveryFact): LegSource {
  if (delivery.feedDeliveryId !== null) return { kind: 'delivery', id: delivery.feedDeliveryId };
  if (stream.origin.kind === 'camera') return { kind: 'camera', id: stream.origin.deviceId };
  return { kind: 'publisher', id: null };
}

/** Why the leg's start stops it: its feed, for a copy, or the stream's origin. */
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

/** Why the delivery is not one its gateway or its pinned device can take (`reasons.fit`). */
function fitReasons({ stream, delivery, found }: Planning): Reason[] {
  const pinned = delivery.pinnedDeviceId;
  // What a gateway that takes one stream at a time has a place for: what a publisher sends straight to it, or a copy
  // of another delivery, which the agent holding that one pushes there as it would to any gateway.
  const fromPublisher = stream.origin.kind === 'publisher' && delivery.feedDeliveryId === null;
  const copied = delivery.feedDeliveryId !== null;
  return FitReasonsRule({
    gatewayId: delivery.gatewayId,
    publishersOnly: found.gateways.get(delivery.gatewayId)?.record.capacity === 'one',
    publishedOrCopied: (fromPublisher || copied) && pinned === null,
    pinnedCameraId: pinned !== null && found.cameraIds.has(pinned) ? pinned : null
  });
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
    observer: { means: 'none', agentId: null },
    decisions: []
  };
}

/**
 * Fills in a leg once its feed is planned: its carrier, whether it is held, who watches it, and what stops it, each
 * decided by a rule (src/plan/rules.ts) and recorded on the leg.
 */
function finish(leg: Leg, planning: Planning): void {
  const { stream, delivery, feed, found } = planning;
  const gateway = found.gateways.get(delivery.gatewayId);
  const { hostAgentId, gatewayId } = leg;
  const pinned = delivery.pinnedDeviceId;
  const { decisions } = recording(() => {
    // Each decision in the order it depends on the last: the carrier, whether it is held, who watches, what stops it.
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
    finish(leg, { stream, delivery, feed: feedDelivery === undefined ? null : legOf(feedDelivery), found });
    legs.push(leg);
    return leg;
  };

  for (const delivery of stream.deliveries) legOf(delivery);
  return legs;
}

/** What every leg of an output's programme shares: where it starts, and who carries and watches it. */
type ProgrammeLeg = Pick<Leg, 'signal' | 'from' | 'carrier' | 'observer' | 'held'>;

/** An output's legs: its programme to each preview's gateway, and to each channel it forwards to that is on. */
function programmeLegs(output: OutputFact, found: Lookups): Leg[] {
  const { id: outputId, agentId } = output;
  const shared: ProgrammeLeg = {
    signal: { kind: 'programme', id: outputId },
    from: { kind: 'programme', id: outputId },
    carrier: agentId === null ? null : { kind: 'agent', id: agentId },
    // Whatever goes out of an output is reported by the agent that sends it.
    observer: { means: 'carrier', agentId },
    held: false
  };
  const previews = output.previews.map((preview): Leg => {
    // What stands at the preview's gateway, then what the rule makes of it.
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
    // A channel is no gateway of the plan's: nothing is known of it but that the output sends there.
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
