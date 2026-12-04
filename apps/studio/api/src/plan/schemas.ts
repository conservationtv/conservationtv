import { ProtocolSchema } from '@conservationtv/protocols';
import { z } from 'zod';

// The plan as it is read (src/plan/plan.ts): the shapes `organisations.plan.get` answers with, and so the types the
// planner makes. Flat on purpose: every part of a leg is a kind and the ID it is about, so a client draws any of them
// the same way.

export const SignalRefSchema = z
  .object({
    kind: z.enum(['stream', 'programme']).describe("A stream, or an output's programme."),
    id: z.string().describe("The stream's ID, or the output's.")
  })
  .meta({ id: 'PlanSignal' });
/** Something with a picture that is delivered: a stream, or an output's programme. */
export type SignalRef = z.output<typeof SignalRefSchema>;

export const LegSourceSchema = z
  .object({
    kind: z
      .enum(['camera', 'publisher', 'delivery', 'programme'])
      .describe(
        "Where the leg starts: a camera an agent pulls, a publisher that pushes it (a person's device or encoder), another delivery of the same signal, or an output's programme."
      ),
    id: z
      .string()
      .nullable()
      .describe("The camera's device ID, the delivery's ID or the output's ID: null for a publisher.")
  })
  .meta({ id: 'PlanLegSource' });
/** Where a leg starts. */
export type LegSource = z.output<typeof LegSourceSchema>;

export const CarrierSchema = z
  .object({
    kind: z
      .enum(['agent', 'device', 'external'])
      .describe(
        "Who moves the leg: one of the organisation's agents, another of its devices (a browser), or someone outside it who is given what to send to (an encoder, a backpack, a member's own browser)."
      ),
    id: z.string().nullable().describe("The agent's or device's ID: null for someone outside.")
  })
  .meta({ id: 'PlanCarrier' });
/** Who moves a leg. */
export type Carrier = z.output<typeof CarrierSchema>;

export const REASON_CODES = [
  'no_carrier',
  'carrier_runs_no_gateway',
  'camera_off',
  'gateway_missing',
  'gateway_accepts_nothing',
  'feed_missing',
  'feed_not_running',
  'feed_carried_elsewhere',
  'publisher_needs_own_gateway',
  'no_agent'
] as const;

export const ReasonSchema = z
  .object({
    code: z
      .enum(REASON_CODES)
      .describe(
        "Why the leg cannot run. `no_carrier`: nobody is placed to move it. `carrier_runs_no_gateway`: the agent pinned to it runs no gateway. `camera_off`: its camera is switched off. `gateway_missing`: its gateway is not there. `gateway_accepts_nothing`: its gateway is not published to. `feed_missing`: what feeds it is not there. `feed_not_running`: what feeds it does not run. `feed_carried_elsewhere`: what feeds it is another device's to carry. `publisher_needs_own_gateway`: an agent takes what a publisher pushes only at the gateway it runs. `no_agent`: its output has no agent."
      ),
    about: z
      .string()
      .nullable()
      .describe(
        'The ID of what the reason is about (an agent, a camera, a gateway, a delivery or an output): null for none.'
      )
  })
  .meta({ id: 'PlanReason' });
/** Why a leg cannot run: a code a client can tell by, and what it is about. */
export type Reason = z.output<typeof ReasonSchema>;
export type ReasonCode = Reason['code'];

export const ObserverSchema = z
  .object({
    means: z
      .enum(['hostAgent', 'stats', 'statsPage', 'carrier', 'none'])
      .describe(
        "How the delivery is watched: by the agent running its gateway, from stats its gateway's relays publish, from a stats page an agent polls, by the agent sending it, or by nothing."
      ),
    agentId: z.string().nullable().describe('The agent that reports on it: null while none does.')
  })
  .meta({ id: 'PlanObserver' });
/** Who reports whether a delivery is arriving, and by what means. */
export type Observer = z.output<typeof ObserverSchema>;

export const LegSchema = z
  .object({
    id: z
      .string()
      .describe("The delivery it arrives as: an exposure's, a preview's or a forward's ID, which reports name too."),
    signal: SignalRefSchema,
    from: LegSourceSchema,
    gatewayId: z.string().describe("The gateway it arrives at; a forward's channel, for a programme sent to one."),
    carrier: CarrierSchema.nullable().describe('Who moves it: null when nobody is placed to.'),
    hostAgentId: z
      .string()
      .nullable()
      .describe("The agent that runs the gateway it arrives at: null for a gateway none of the organisation's runs."),
    held: z
      .boolean()
      .describe(
        'Whether it arrives at a gateway an agent of the organisation runs and serves it from, rather than being sent on to another.'
      ),
    accepts: z.array(ProtocolSchema).describe('The protocols its gateway is published to by.'),
    runs: z.boolean().describe('Whether nothing in the topology stops it: false with the reasons why.'),
    reasons: z.array(ReasonSchema),
    observer: ObserverSchema
  })
  .meta({ id: 'PlanLeg' });
/** One movement of a signal into a delivery. */
export type Leg = z.output<typeof LegSchema>;

export const PlanSchema = z
  .object({
    organisationId: z.string(),
    revision: z
      .string()
      .describe('A digest of the plan: the same while the topology makes the same plan, whoever asks and whenever.'),
    legs: z
      .array(LegSchema)
      .describe(
        "Every leg: each stream's in turn, a delivery's feed before it, then each output's previews and forwards."
      )
  })
  .meta({ id: 'Plan' });
export type Plan = z.output<typeof PlanSchema>;
