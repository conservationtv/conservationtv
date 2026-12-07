import { CarriedDutySchema, DutySourceSchema, type DutySource } from '@conservationtv/duties';
import { ProtocolSchema } from '@conservationtv/protocols';
import { DecisionSchema } from '@conservationtv/rules';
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
  'gateway_holds_another',
  'gateway_takes_publishers_only',
  'pinned_cannot_send',
  'feed_missing',
  'feed_sends_nothing_on',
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
        "Why the leg cannot run. `no_carrier`: nobody is placed to move it. `carrier_runs_no_gateway`: the agent pinned to it runs no gateway. `camera_off`: its camera is switched off. `gateway_missing`: its gateway is not there. `gateway_accepts_nothing`: its gateway is not published to. `gateway_holds_another`: its gateway holds one delivery at a time, and already holds another. `gateway_takes_publishers_only`: its gateway takes only what a publisher sends straight to it or a copy of another delivery, so no camera's stream from its source, nothing a device is pinned to send, and no output's programme. `pinned_cannot_send`: the device pinned to send it is a camera, which sends nothing. `feed_missing`: what feeds it is not there. `feed_sends_nothing_on`: what feeds it is at a gateway nothing is sent on from. `feed_not_running`: what feeds it does not run. `feed_carried_elsewhere`: what feeds it is another device's to carry. `publisher_needs_own_gateway`: an agent takes what a publisher pushes only at the gateway it runs. `no_agent`: its output has no agent."
      ),
    about: z
      .string()
      .nullable()
      .describe(
        'The ID of what the reason is about (an agent, a camera, a gateway, a delivery or an output): null for none.'
      ),
    permanent: z
      .boolean()
      .describe(
        'Whether the leg can never run as it is made: only changing or removing the delivery, or what it names, would let it. A write that would make such a leg is refused. False for what may yet change with nothing rewritten, such as a camera switched off or an agent that is not active.'
      )
  })
  .meta({ id: 'PlanReason' });
/** Why a leg cannot run: a code a client can tell by, and what it is about. */
export type Reason = z.output<typeof ReasonSchema>;
export type ReasonCode = Reason['code'];

export const ObservationSchema = z
  .enum(['hostAgent', 'stats', 'statsPage', 'none'])
  .describe(
    'How a delivery at a gateway is watched: by the agent that runs it, from stats its relays publish, from a stats page an agent polls, or by nothing.'
  );
/** How a delivery at a gateway is watched. */
export type Observation = z.output<typeof ObservationSchema>;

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
    observer: ObserverSchema,
    decisions: z
      .array(DecisionSchema)
      .describe(
        'The rules that decided the above, each with what it gave, in the order they finished: who carries it, whether it is held, who watches it, and what stops it. `plan.rules.list` says what each rule is.'
      )
  })
  .meta({ id: 'PlanLeg' });
/** One movement of a signal into a delivery. */
export type Leg = z.output<typeof LegSchema>;

export const PlanGatewaySchema = z
  .object({
    id: z.string().describe("The gateway: a built-in one's slug, or one of the organisation's."),
    name: z.string(),
    networkId: z.string().nullable().describe('The network it is on: null on the internet.'),
    accepts: z.array(ProtocolSchema).describe('The protocols it is published to by.'),
    offers: z.array(ProtocolSchema).describe('The protocols it is read by.'),
    capacity: z.enum(['one', 'many']).describe('Whether it holds one signal at a time, or any number.'),
    host: z
      .enum(['platform', 'agent', 'hosted'])
      .describe('Who runs it: the deployment, the active agent of its network, or someone else on the internet.'),
    onSite: z
      .boolean()
      .describe(
        'Whether it is on site: an agent of the organisation runs it, on one of its networks. Where a publisher on that network sends, and what sends a stream on to the internet.'
      ),
    hostAgentId: z
      .string()
      .nullable()
      .describe('The agent that runs it now: null for one no agent of the organisation does.'),
    observed: z
      .enum(['hostAgent', 'stats', 'statsPage', 'none'])
      .describe(
        'How a delivery at it is watched: by the agent that runs it, from stats its relays publish, from a stats page an agent polls, or by nothing.'
      )
  })
  .meta({ id: 'PlanGateway' });
/** A gateway as the plan reads it: what it is, said once, whatever kind it is. */
export type PlanGateway = z.output<typeof PlanGatewaySchema>;

export const ReaderSchema = z
  .object({
    kind: z.enum(['browser', 'output']).describe("Who reads: a member's browser, or the agent an output runs on."),
    id: z.string().nullable().describe("The output's ID: null for a browser.")
  })
  .meta({ id: 'PlanReader' });
/** Who reads a stream. */
export type Reader = z.output<typeof ReaderSchema>;

export const RouteSchema = z
  .object({
    streamId: z.string(),
    reader: ReaderSchema,
    deliveryId: z
      .string()
      .nullable()
      .describe('The delivery the reader would read, were every delivery healthy: null when it can read none.'),
    protocol: ProtocolSchema.nullable().describe('The protocol it would read it by: null when it can read none.'),
    reason: z
      .enum(['undelivered', 'unreachable', 'unplayable'])
      .nullable()
      .describe(
        'Why the reader can read none. `undelivered`: the stream has no delivery. `unreachable`: every delivery is on a network the reader is not on, or at a gateway other than the one its output reads from. `unplayable`: those it reaches are read only by protocols it cannot play. Null when it can read one.'
      )
  })
  .meta({ id: 'PlanRoute' });
/** How one reader reads one stream, or why it cannot. */
export type Route = z.output<typeof RouteSchema>;

export { DutySourceSchema, type DutySource };

export const DutySchema = CarriedDutySchema.extend({
  accepts: z.array(ProtocolSchema).describe('For a delivery it sends: the protocols that gateway is published to by.'),
  decisions: z.array(DecisionSchema).describe('The rules that decided the duty, each with what it gave.')
}).meta({ id: 'PlanDuty' });
/** One thing an agent does for a stream's delivery (`@conservationtv/duties`), with what decided it. */
export type Duty = z.output<typeof DutySchema>;

export const WatchSchema = z
  .object({
    deliveryId: z.string(),
    gatewayId: z.string(),
    means: z.enum(['hostAgent', 'stats', 'statsPage']).describe('How it watches the delivery.')
  })
  .meta({ id: 'PlanWatch' });
/** A delivery an agent reports on. */
export type Watch = z.output<typeof WatchSchema>;

export const AgentPlanSchema = z
  .object({
    agentId: z.string(),
    gatewayId: z.string().nullable().describe('The gateway it runs: null for an agent that runs none.'),
    duties: z.array(DutySchema).describe("What it does for streams' deliveries, in the plan's order."),
    programmes: z
      .array(z.string())
      .describe(
        "The legs of outputs' programmes it carries, by delivery: each preview and forward of an output it runs."
      ),
    probes: z.array(z.string()).describe('The cameras it probes, by device: those its duties come from, switched on.'),
    watches: z.array(WatchSchema).describe('The deliveries it reports on.')
  })
  .meta({ id: 'PlanAgent' });
/** An agent's part of the plan, in the plan's own words: nothing here names what the agent runs to do it. */
export type AgentPlan = z.output<typeof AgentPlanSchema>;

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

export const ProposedDeliverySchema = z
  .object({
    gatewayId: z.string().describe('The gateway the delivery is to.'),
    feedGatewayId: z
      .string()
      .nullable()
      .describe("The gateway of the proposed delivery that feeds it: null for one fed by the stream's origin."),
    pinnedDeviceId: z.string().nullable().describe('The device pinned to carry it: null for one the plan chooses.')
  })
  .meta({ id: 'PlanProposedDelivery' });
/** A delivery a stream would be made with. */
export type ProposedDelivery = z.output<typeof ProposedDeliverySchema>;

export const RefusalSchema = z
  .enum(['invalid_reference', 'unsupported_delivery', 'in_use'])
  .nullable()
  .describe(
    'How a write that would make the leg is refused: `invalid_reference` for something it names that is not there or cannot be what it is named as, `unsupported_delivery` for a delivery its gateway has no place for, `in_use` for a gateway that already holds another. Null for one that may be made.'
  );
/** How a write is refused, if it is. */
export type Refusal = z.output<typeof RefusalSchema>;

export const StreamProposalSchema = z
  .object({
    deliveries: z.array(ProposedDeliverySchema).describe('The deliveries, in the order they would be made.'),
    legs: z
      .array(LegSchema)
      .describe(
        "The plan's leg into each, were the stream made: each named by its gateway's ID, as it has no delivery yet."
      ),
    refusal: RefusalSchema.describe(
      'How making the stream would be refused, for the first of its deliveries that could never run: null when it may be made.'
    )
  })
  .meta({ id: 'PlanStreamProposal' });
export const DeliveryProposalSchema = z
  .object({
    leg: LegSchema.describe(
      'The plan’s leg into the delivery, were it made or changed as asked: named `proposed` for one not made yet.'
    ),
    refusal: RefusalSchema
  })
  .meta({ id: 'PlanDeliveryProposal' });
/** How the plan would move one delivery, made or changed as asked, and whether the write would be refused. */
export type DeliveryProposal = z.output<typeof DeliveryProposalSchema>;

/** What is proposed, and the plan's leg into each delivery of it, each named by its gateway's ID. */
export type StreamProposal = z.output<typeof StreamProposalSchema>;
