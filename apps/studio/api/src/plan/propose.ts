import { isOnSite, type DeliveryFact, type Facts, type GatewayFact, type Origin, type StreamFact } from './facts.ts';
import { legInto, legsOf, plan } from './plan.ts';
import { CameraStreamGatewaysRule, DeliveryDefaultsRule, RefusalRule } from './rules.ts';
import type { DeliveryProposal, ProposedDelivery, StreamProposal } from './schemas.ts';

export type { DeliveryProposal, ProposedDelivery, StreamProposal };

// What a stream's deliveries would be, before any is made: the one place that says what feeds a new delivery and who
// is pinned to it when nobody chose. Pure, from the facts and what is asked for, so the page that offers a new stream
// shows what making it will do, and making it does that (src/services/streams.ts).
//
// Given the gateways a stream is to go to:
//
//   on site    a gateway an agent runs: fed by the stream's origin, and left to the plan to carry.
//   elsewhere  any other. One that holds a single signal is where a publisher sends, so it is fed by the origin and
//              nothing is pinned. Otherwise it is fed by the first on-site delivery, if there is one, which that
//              gateway's agent sends on; with none, a camera's is fed by the camera and pinned to the active agent of
//              the camera's network, the only device placed to pull it, and a publisher's is fed by its publisher.
//
// A device the publisher's stream is to be published by is pinned to each delivery its origin feeds, but never to one
// at a gateway that holds a single signal.
//
// Deliveries on site come first, each before what it feeds, in the order asked for: the order they are made in.

/** What is asked for: where the stream comes from, the gateways it goes to, and a device to publish it, if one is named. */
export interface StreamProposalAsk {
  origin: Origin;
  /** The gateways, in the order chosen: one not there is left out. */
  gatewayIds: readonly string[];
  /** The device a publisher's stream is published by: null for whoever is given what to send to. */
  publisherDeviceId: string | null;
}

/** The ID a stream that is not made yet is planned under. */
export const PROPOSED_STREAM_ID = 'proposed';

const onSite = (gateway: GatewayFact) => isOnSite(gateway.record.host, gateway.networkId);

/** The active agent of a network: the one device placed to pull a camera on it. */
function activeAgent(facts: Facts, networkId: string | null): string | null {
  if (networkId === null) return null;
  return facts.agents.find(agent => agent.active && agent.networkId === networkId)?.id ?? null;
}

/** The deliveries the stream would be made with, in the order they are made (`delivery.defaults`, src/plan/rules.ts). */
export function proposeDeliveries(facts: Facts, ask: StreamProposalAsk): ProposedDelivery[] {
  const gateways = new Map(facts.gateways.map(gateway => [gateway.id, gateway]));
  const chosen = [...new Set(ask.gatewayIds)].flatMap(id => gateways.get(id) ?? []);
  return DeliveryDefaultsRule({
    origin: ask.origin.kind,
    cameraAgentId: ask.origin.kind === 'camera' ? activeAgent(facts, ask.origin.networkId) : null,
    publisherDeviceId: ask.publisherDeviceId,
    gateways: chosen.map(gateway => ({ id: gateway.id, onSite: onSite(gateway), capacity: gateway.record.capacity }))
  });
}

/**
 * The deliveries a new camera's stream is made with, nobody having chosen (`stream.defaults`): on site on the
 * camera's network, and conservation.tv.
 */
export function proposeCameraDeliveries(facts: Facts, origin: Origin): ProposedDelivery[] {
  const gatewayIds = CameraStreamGatewaysRule({
    cameraNetworkId: origin.kind === 'camera' ? origin.networkId : null,
    // Built-in gateways are on no network, so only the organisation's own can be on site.
    gateways: facts.gateways.map(gateway => ({ id: gateway.id, networkId: gateway.networkId, onSite: onSite(gateway) }))
  });
  return proposeDeliveries(facts, { origin, gatewayIds, publisherDeviceId: null });
}

/** The proposed deliveries as a stream's facts: each delivery standing in by its gateway's ID. */
export function proposedStream(origin: Origin, deliveries: readonly ProposedDelivery[]): StreamFact {
  return {
    id: PROPOSED_STREAM_ID,
    name: '',
    origin,
    deliveries: deliveries.map((delivery): DeliveryFact => ({
      id: delivery.gatewayId,
      gatewayId: delivery.gatewayId,
      feedDeliveryId: delivery.feedGatewayId,
      pinnedDeviceId: delivery.pinnedDeviceId,
      proposed: true
    }))
  };
}

/**
 * The deliveries the stream would be made with, and how the plan would move each were it made beside everything the
 * organisation has: who carries and watches it, or why it could not run.
 */
export function proposeStream(facts: Facts, ask: StreamProposalAsk): StreamProposal {
  const deliveries = proposeDeliveries(facts, ask);
  const stream = proposedStream(ask.origin, deliveries);
  const planned = plan({ ...facts, streams: [...facts.streams, stream] });
  const legs = legsOf(planned, { kind: 'stream', id: PROPOSED_STREAM_ID });
  // Deliveries are made in order, so the first that would be refused is how making the stream is.
  const refusals = legs.map(leg => RefusalRule({ reasons: leg.reasons }));
  return { deliveries, legs, refusal: refusals.find(refusal => refusal !== null) ?? null };
}

/** One delivery of a stream that is there, to be made, or changed in what feeds it and who is pinned to it. */
export interface DeliveryAsk {
  streamId: string;
  /** The delivery to change: null for one to make. */
  deliveryId: string | null;
  /** The gateway a new delivery goes to. One that is there stays at the gateway it was made at. */
  gatewayId: string;
  feedDeliveryId: string | null;
  pinnedDeviceId: string | null;
}

/** The ID a delivery that is not made yet is planned under. */
export const PROPOSED_DELIVERY_ID = 'proposed';

/** The stream's deliveries with the one asked for made last, or changed where it stands. */
function withDelivery(stream: StreamFact, ask: DeliveryAsk): DeliveryFact[] {
  const { feedDeliveryId, pinnedDeviceId } = ask;
  if (ask.deliveryId === null) {
    return [
      ...stream.deliveries,
      { id: PROPOSED_DELIVERY_ID, gatewayId: ask.gatewayId, feedDeliveryId, pinnedDeviceId, proposed: true }
    ];
  }
  return stream.deliveries.map(delivery =>
    delivery.id === ask.deliveryId ? { ...delivery, feedDeliveryId, pinnedDeviceId } : delivery
  );
}

/**
 * How the plan would move one delivery were it made, or changed, as asked, beside everything the organisation has,
 * and how the write would be refused (`delivery.refusal`): what `checkPlanned` (src/topology/exposures.ts) decides
 * after the write, decided before it. Undefined for a stream, or a delivery to change, that is not there.
 */
export function proposeDelivery(facts: Facts, ask: DeliveryAsk): DeliveryProposal | undefined {
  const stream = facts.streams.find(candidate => candidate.id === ask.streamId);
  if (stream === undefined) return undefined;
  const changed = { ...stream, deliveries: withDelivery(stream, ask) };
  const streams = facts.streams.map(candidate => (candidate.id === stream.id ? changed : candidate));
  const leg = legInto(plan({ ...facts, streams }), ask.deliveryId ?? PROPOSED_DELIVERY_ID);
  if (leg === undefined) return undefined;
  return { leg, refusal: RefusalRule({ reasons: leg.reasons }) };
}
