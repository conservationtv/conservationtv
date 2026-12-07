import { recording } from '@conservationtv/rules';
import type { Facts } from './facts.ts';
import { hostedGateways } from './plan.ts';
import { DutyRule } from './rules.ts';
import type { AgentPlan, Duty, Leg, Plan, Watch } from './schemas.ts';

function localDelivery(leg: Leg, legs: ReadonlyMap<string, Leg>, seen = new Set<string>()): string {
  const feed = leg.from.kind === 'delivery' && leg.from.id !== null ? legs.get(leg.from.id) : undefined;
  if (leg.held || feed === undefined || seen.has(leg.id)) return leg.id;
  return localDelivery(feed, legs, seen.add(leg.id));
}

function dutyOf(leg: Leg, agentId: string, legs: ReadonlyMap<string, Leg>): Duty | undefined {
  const feed = leg.from.kind === 'delivery' && leg.from.id !== null ? legs.get(leg.from.id) : undefined;
  const readsDeliveryId = feed === undefined ? null : localDelivery(feed, legs);
  const { result, decisions } = recording(() => DutyRule({ leg, agentId, readsDeliveryId }));
  return result === null ? undefined : { ...result, decisions };
}

function watchesOf(planned: Plan, agentId: string): Watch[] {
  return planned.legs.flatMap((leg): Watch[] => {
    const { means, agentId: observer } = leg.observer;
    if (observer !== agentId || means === 'none' || means === 'carrier') return [];
    return [{ deliveryId: leg.id, gatewayId: leg.gatewayId, means }];
  });
}

export function agentPlan(planned: Plan, facts: Facts, agentId: string): AgentPlan {
  const legs = new Map(planned.legs.map(leg => [leg.id, leg]));
  const duties = planned.legs.flatMap(leg => dutyOf(leg, agentId, legs) ?? []);
  const programmes = planned.legs
    .filter(leg => leg.signal.kind === 'programme' && leg.carrier?.id === agentId)
    .map(leg => leg.id);
  const streams = new Set(duties.map(duty => duty.streamId));
  const cameras = facts.streams.flatMap(stream => {
    const { origin } = stream;
    return streams.has(stream.id) && origin.kind === 'camera' && origin.enabled ? [origin.deviceId] : [];
  });
  return {
    agentId,
    gatewayId: hostedGateways(facts).get(agentId) ?? null,
    duties,
    programmes,
    probes: [...new Set(cameras)],
    watches: watchesOf(planned, agentId)
  };
}

/** Every agent's part of the plan, in the facts' order. */
export function agentPlans(planned: Plan, facts: Facts): AgentPlan[] {
  return facts.agents.map(agent => agentPlan(planned, facts, agent.id));
}
