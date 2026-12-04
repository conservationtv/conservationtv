import type { DeliveryFact, Facts, GatewayFact, Origin, StreamFact } from './facts.ts';
import { legsOf, plan } from './plan.ts';
import type { ProposedDelivery, StreamProposal } from './schemas.ts';

export type { ProposedDelivery, StreamProposal };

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

/** Whether an agent of the organisation runs the gateway, where it is on a network: where a camera is pulled to first. */
const onSite = (gateway: GatewayFact) => gateway.record.host === 'agent' && gateway.networkId !== null;

/** The active agent of a network: the one device placed to pull a camera on it. */
function activeAgent(facts: Facts, networkId: string | null): string | null {
  if (networkId === null) return null;
  return facts.agents.find(agent => agent.active && agent.networkId === networkId)?.id ?? null;
}

/** The deliveries the stream would be made with, in the order they are made. */
export function proposeDeliveries(facts: Facts, ask: StreamProposalAsk): ProposedDelivery[] {
  const gateways = new Map(facts.gateways.map(gateway => [gateway.id, gateway]));
  const chosen = [...new Set(ask.gatewayIds)].flatMap(id => gateways.get(id) ?? []);
  const pushed = ask.origin.kind === 'publisher';
  const publisher = pushed ? ask.publisherDeviceId : null;

  const site = chosen.filter(onSite);
  const feeder = site[0];
  const local = site.map(gateway => ({ gatewayId: gateway.id, feedGatewayId: null, pinnedDeviceId: publisher }));

  const puller = ask.origin.kind === 'camera' ? activeAgent(facts, ask.origin.networkId) : publisher;
  const elsewhere = chosen
    .filter(gateway => !onSite(gateway))
    .map((gateway): ProposedDelivery => {
      if (gateway.record.capacity === 'one') {
        return { gatewayId: gateway.id, feedGatewayId: null, pinnedDeviceId: null };
      }
      if (feeder !== undefined) return { gatewayId: gateway.id, feedGatewayId: feeder.id, pinnedDeviceId: null };
      return { gatewayId: gateway.id, feedGatewayId: null, pinnedDeviceId: puller };
    });
  return [...local, ...elsewhere];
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
      pinnedDeviceId: delivery.pinnedDeviceId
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
  return { deliveries, legs: legsOf(planned, { kind: 'stream', id: PROPOSED_STREAM_ID }) };
}
