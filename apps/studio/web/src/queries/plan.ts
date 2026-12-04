import { queryOptions } from '@tanstack/react-query';
import type { PlanGetV1Output } from '@conservationtv/studio-sdk/versions';

import { api } from '@/lib/api';

// An organisation's plan (apps/studio/api/src/plan): every movement of every signal, who carries and who watches each,
// and why each that cannot run cannot; how each reader reads each stream; and each gateway as the plan reads it. The
// API derives it from the topology alone, so what is shown here is what the agents are told. What reads it selects its
// part: a stream's legs, an output's, a gateway's record.

export type Plan = PlanGetV1Output;
export type Leg = Plan['legs'][number];
export type LegReason = Leg['reasons'][number];
export type PlanGateway = Plan['gateways'][number];
export type PlanRoute = Plan['routes'][number];

/**
 * The organisation's plan, asked for again after anything is changed (src/lib/query-client.ts), and now and then for
 * what others change.
 */
export const planQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['plan', organisationId] as const,
    queryFn: async () => {
      const result = await api.organisations.plan.get.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result;
    },
    refetchInterval: 30_000
  });

/** A signal's legs, by the delivery each arrives as. */
export function legsOf(plan: Plan, kind: Leg['signal']['kind'], id: string): Map<string, Leg> {
  const legs = plan.legs.filter(leg => leg.signal.kind === kind && leg.signal.id === id);
  return new Map(legs.map(leg => [leg.id, leg]));
}

/** How each reader reads a stream, or why it cannot: a member's browser first, then each output with an agent. */
export function routesOf(plan: Plan, streamId: string): PlanRoute[] {
  return plan.routes.filter(route => route.streamId === streamId);
}

/** Each gateway as the plan reads it, by ID. */
export type GatewayRecords = ReadonlyMap<string, PlanGateway>;

export function gatewayRecordsOf(plan: Plan): GatewayRecords {
  return new Map(plan.gateways.map(gateway => [gateway.id, gateway]));
}

/** Whether the gateway holds one signal at a time, which is then only what is published to it from outside. */
export function holdsOne(records: GatewayRecords, gatewayId: string): boolean {
  return records.get(gatewayId)?.capacity === 'one';
}
