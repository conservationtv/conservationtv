import type { Protocol } from '@conservationtv/protocols';
import type { Facts } from './facts.ts';
import { hostedGateways } from './plan.ts';
import { ReaderRouteRule, type ReaderRouteInput, type RouteCandidate } from './rules.ts';
import type { PlanGateway, Reader, Route } from './schemas.ts';

// How each reader reads each stream, or why it cannot: known from the topology alone, before anyone presses play.
// Pure, by the order a read is chosen in when it is asked for (`chooseDelivery`, src/gateways/delivery.ts), leaving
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

/** A reader of the organisation's streams: who it is, where, and what it plays. */
type PlannedReader = Pick<ReaderRouteInput, 'reader' | 'networkId' | 'inputGatewayId' | 'plays'>;

/** Everyone who reads the organisation's streams: a member's browser, and each output that has an agent. */
function readersOf(facts: Facts): PlannedReader[] {
  const networks = new Map(facts.agents.map(agent => [agent.id, agent.networkId]));
  const browser: PlannedReader = {
    reader: { kind: 'browser', id: null },
    networkId: null,
    inputGatewayId: null,
    plays: [...BROWSER_PLAYS]
  };
  const outputs = facts.outputs.flatMap((output): PlannedReader[] => {
    if (output.agentId === null) return [];
    const networkId = networks.get(output.agentId) ?? null;
    const reader: Reader = { kind: 'output', id: output.id };
    return [{ reader, networkId, inputGatewayId: output.inputGatewayId, plays: [...AGENT_PLAYS] }];
  });
  return [browser, ...outputs];
}

/**
 * Every reader's route to every stream (`route.reader`, src/plan/rules.ts): each stream's in turn, a browser's first,
 * then each output's.
 */
export function routes(facts: Facts): Route[] {
  const gateways = new Map(facts.gateways.map(gateway => [gateway.id, gateway]));
  const readers = readersOf(facts);
  return facts.streams.flatMap(stream => {
    // A delivery whose gateway is not there is read by nobody.
    const candidates = stream.deliveries.flatMap((delivery): RouteCandidate[] => {
      const gateway = gateways.get(delivery.gatewayId);
      if (gateway === undefined) return [];
      const { networkId, record } = gateway;
      return [{ deliveryId: delivery.id, gatewayId: gateway.id, networkId, offers: [...record.offers] }];
    });
    return readers.map(who => ReaderRouteRule({ streamId: stream.id, ...who, candidates }));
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
