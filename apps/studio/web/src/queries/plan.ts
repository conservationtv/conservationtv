import { queryOptions } from '@tanstack/react-query';
import type {
  DeliveryProposeV1Output,
  PlanGetV1Output,
  PlanProposeV1Output,
  RuleListV1Output
} from '@conservationtv/studio-sdk/versions';

import { api } from '@/lib/api';
import { FOLLOWED_REFETCH_MS } from '@/queries/followed';

// An organisation's plan (apps/studio/api/src/plan): every movement of every signal, who carries and who watches each,
// and why each that cannot run cannot; how each reader reads each stream; and each gateway as the plan reads it. The
// API derives it from the topology alone, so what is shown here is what the agents are told. What reads it selects its
// part: a stream's legs, an output's, a gateway's record.

export type Plan = PlanGetV1Output;
export type Leg = Plan['legs'][number];
export type LegReason = Leg['reasons'][number];
export type PlanGateway = Plan['gateways'][number];
export type PlanRoute = Plan['routes'][number];
export type AgentPlan = Plan['agents'][number];
export type AgentDuty = AgentPlan['duties'][number];

/**
 * The organisation's plan, asked for again after anything is changed (src/lib/query-client.ts), and whenever the
 * organisation's controller says others changed something (`useControllerFollow`).
 */
export const planQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['plan', organisationId] as const,
    queryFn: async () => {
      const result = await api.organisations.plan.get.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result;
    },
    refetchInterval: FOLLOWED_REFETCH_MS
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

/**
 * Whether a delivery at the gateway may carry smaller sizes beside its source's picture: only one published to by MoQ
 * alone, whose catalog lists several pictures, as the API decides (`sizes_not_carried`).
 */
export function takesSizes(records: GatewayRecords, gatewayId: string): boolean {
  const accepts = records.get(gatewayId)?.accepts ?? [];
  return accepts.length > 0 && accepts.every(protocol => protocol === 'moq');
}

/** A stream that is not made yet: where it would come from, the gateways it would go to, and who would publish it. */
export interface StreamAsk {
  sourceDeviceId: string | null;
  gatewayIds: string[];
  publisherDeviceId: string | null;
}

export type StreamProposal = PlanProposeV1Output;
export type ProposedDelivery = StreamProposal['deliveries'][number];

/**
 * What the stream asked for would be made with, and how the plan would move it (`organisations.plan.propose`): what
 * `organisations.streams.create` makes for the same ask. Nothing is written by asking.
 */
export const streamProposalQueryOptions = (organisationId: string, ask: StreamAsk) =>
  queryOptions({
    queryKey: ['plan', organisationId, 'proposal', ask] as const,
    queryFn: async () => {
      const result = await api.organisations.plan.propose.v1({ id: organisationId, ...ask });
      if (result instanceof Error) throw result;
      return result;
    }
  });

/** One delivery of a stream that is there, to be made (`exposureId` null) or changed in what it takes and who sends it. */
export interface DeliveryAsk {
  streamId: string;
  exposureId: string | null;
  gatewayId: string;
  upstreamExposureId: string | null;
  publisherDeviceId: string | null;
}

export type DeliveryProposal = DeliveryProposeV1Output;

/**
 * How the plan would move the delivery asked for, and how writing it would be refused, if it would
 * (`organisations.plan.deliveries.propose`): decided by the rules the write is, so a form shows before it is sent
 * what the write will do. Nothing is written by asking.
 */
export const deliveryProposalQueryOptions = (organisationId: string, ask: DeliveryAsk) =>
  queryOptions({
    queryKey: ['plan', organisationId, 'delivery-proposal', ask] as const,
    queryFn: async () => {
      const result = await api.organisations.plan.deliveries.propose.v1({ id: organisationId, ...ask });
      if (result instanceof Error) throw result;
      return result;
    }
  });

/** A rule plans are made by: what it decides, and how. */
export type PlanRule = RuleListV1Output['rules'][number];

/**
 * The rules plans are made by (`plan.rules.list`), which a leg's decisions name. They are the API's code, the same
 * for everyone, so they are read once and kept.
 */
export const planRuleListQueryOptions = () =>
  queryOptions({
    queryKey: ['plan-rules'] as const,
    queryFn: async () => {
      const result = await api.plan.rules.list.v1({});
      if (result instanceof Error) throw result;
      return result.rules;
    },
    staleTime: Infinity
  });
