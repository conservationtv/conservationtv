import type { Protocol } from '@conservationtv/protocols';
import { chooseDelivery, reachable, type DeliveryCandidate, type DeliveryReader } from '../gateways/delivery.ts';
import type { Facts, StreamFact } from './facts.ts';
import { hostedGateways } from './plan.ts';
import type { PlanGateway, Reader, Route } from './schemas.ts';

// How each reader reads each stream, or why it cannot: known from the topology alone, before anyone presses play.
// Pure, by the rules a read is chosen by when it is asked for (`chooseDelivery`, src/gateways/delivery.ts), leaving
// out only what is observed (health, and whether a pushed delivery is live now): this is the route a reader would
// take were every delivery healthy.

/**
 * What a member's browser plays: MoQ, from conservation.tv. The studio's player reads nothing else, so a stream
 * delivered only elsewhere shows its card there.
 */
export const BROWSER_PLAYS = ['moq'] as const satisfies readonly Protocol[];

/**
 * What an output's agent plays into OBS, in its order. The agent's own to change (apps/agent/core/src/output/obs/
 * relay.ts, `PROTOCOLS`), kept here until agents say what they play when they ask for their configuration.
 */
export const AGENT_PLAYS = ['moq', 'rtsps', 'rtmps', 'rtsp', 'rtmp', 'srt'] as const satisfies readonly Protocol[];

/** A reader of the organisation's streams, as a read is chosen for it. */
interface PlannedReader extends DeliveryReader {
  reader: Reader;
}

/** Everyone who reads the organisation's streams: a member's browser, and each output that has an agent. */
function readersOf(facts: Facts): PlannedReader[] {
  const networks = new Map(facts.agents.map(agent => [agent.id, agent.networkId]));
  const browser: PlannedReader = {
    reader: { kind: 'browser', id: null },
    networkId: null,
    inputGatewayId: null,
    protocols: BROWSER_PLAYS
  };
  const outputs = facts.outputs.flatMap((output): PlannedReader[] => {
    if (output.agentId === null) return [];
    const networkId = networks.get(output.agentId) ?? null;
    const reader: Reader = { kind: 'output', id: output.id };
    return [{ reader, networkId, inputGatewayId: output.inputGatewayId, protocols: AGENT_PLAYS }];
  });
  return [browser, ...outputs];
}

/** How one reader reads one stream: the delivery it would be chosen, or why it reaches or plays none. */
function routeOf(stream: StreamFact, candidates: DeliveryCandidate[], who: PlannedReader): Route {
  const chosen = chooseDelivery(candidates, who);
  if (chosen !== undefined) {
    const { exposureId: deliveryId } = chosen.candidate;
    // SAFETY: a reader's protocols are all delivery protocols, and the one chosen is one of them.
    return { streamId: stream.id, reader: who.reader, deliveryId, protocol: chosen.protocol as Protocol, reason: null };
  }
  const reached = candidates.some(candidate => reachable(candidate, who));
  const none = candidates.length === 0 ? 'undelivered' : 'unreachable';
  return {
    streamId: stream.id,
    reader: who.reader,
    deliveryId: null,
    protocol: null,
    reason: reached ? 'unplayable' : none
  };
}

/** Every reader's route to every stream: each stream's in turn, a browser's first, then each output's. */
export function routes(facts: Facts): Route[] {
  const gateways = new Map(facts.gateways.map(gateway => [gateway.id, gateway]));
  const readers = readersOf(facts);
  return facts.streams.flatMap(stream => {
    // A delivery whose gateway is not there is read by nobody.
    const candidates = stream.deliveries.flatMap((delivery): DeliveryCandidate[] => {
      const gateway = gateways.get(delivery.gatewayId);
      if (gateway === undefined) return [];
      const { networkId, record } = gateway;
      return [{ exposureId: delivery.id, gatewayId: gateway.id, networkId, egress: record.offers, failing: false }];
    });
    return readers.map(who => routeOf(stream, candidates, who));
  });
}

/** Each gateway as the plan reads it, with the agent that runs it now. */
export function planGateways(facts: Facts): PlanGateway[] {
  const hosts = new Map([...hostedGateways(facts)].map(([agentId, gatewayId]) => [gatewayId, agentId]));
  return facts.gateways.map(({ id, name, networkId, record }) => ({
    id,
    name,
    networkId,
    accepts: [...record.accepts],
    offers: [...record.offers],
    capacity: record.capacity,
    host: record.host,
    hostAgentId: hosts.get(id) ?? null,
    observed: record.observed
  }));
}
