import { AGENT_PLAYS, BROWSER_PLAYS } from '@conservationtv/protocols';
import { isOnSite, type Facts } from './facts.ts';
import { hostedGateways } from './plan.ts';
import { ReaderRouteRule, type ReaderRouteInput, type RouteCandidate } from './rules.ts';
import type { PlanGateway, Reader, Route } from './schemas.ts';

type PlannedReader = Pick<ReaderRouteInput, 'reader' | 'networkId' | 'inputGatewayId' | 'plays'>;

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

export function routes(facts: Facts): Route[] {
  const gateways = new Map(facts.gateways.map(gateway => [gateway.id, gateway]));
  const readers = readersOf(facts);
  return facts.streams.flatMap(stream => {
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
    onSite: isOnSite(record.host, networkId),
    hostAgentId: hosts.get(id) ?? null,
    observed: record.observed
  }));
}
