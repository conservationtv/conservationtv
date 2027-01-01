import { ServeDutiesRule } from '@conservationtv/duties';
import { rule } from '@conservationtv/rules';
import { ProtocolSchema } from '@conservationtv/protocols';
import { z } from 'zod';
import {
  CarrierSchema,
  DutySchema,
  LegSchema,
  ObservationSchema,
  ObserverSchema,
  ProposedDeliverySchema,
  ReaderSchema,
  ReasonSchema,
  RefusalSchema,
  RouteSchema,
  type Carrier,
  type Duty,
  type DutySource,
  type Leg,
  type Reason,
  type ReasonCode,
  type Refusal,
  type Route
} from './schemas.ts';

// The decisions the plan is made of (src/plan/plan.ts), each a rule (`@conservationtv/rules`): what it takes, what it
// gives and how it decides are said once, here, and are what `plan.rules.list` documents and what each leg records
// (`decisions`). The plan does the looking up and the ordering; nothing but these decides anything.

const byAgent = (id: string): Carrier => ({ kind: 'agent', id });
const EXTERNAL: Carrier = { kind: 'external', id: null };

/**
 * The reasons that stand whatever else changes: only changing or removing the delivery, or what it names, lets it
 * run. A write that would make a leg with one is refused (`delivery.refusal`); the rest are shown, and may pass.
 */
export const PERMANENT_REASONS: ReadonlySet<ReasonCode> = new Set<ReasonCode>([
  'gateway_missing',
  'gateway_accepts_nothing',
  'gateway_holds_another',
  'gateway_takes_publishers_only',
  'pinned_cannot_send',
  'feed_missing',
  'feed_sends_nothing_on'
]);

const reason = (code: ReasonCode, about: string | null = null): Reason => ({
  code,
  about,
  permanent: PERMANENT_REASONS.has(code)
});

/** The agent carrying something: null for what a device or someone outside carries, or nobody does. */
export function carryingAgent(carrier: Carrier | null): string | null {
  return carrier?.kind === 'agent' ? carrier.id : null;
}

/** Whether the agent has the leg's signal itself: it carries the leg, or holds what a publisher pushes. */
export function handledBy(leg: Leg, agentId: string): boolean {
  if (leg.carrier?.kind === 'agent') return leg.carrier.id === agentId;
  return leg.carrier?.kind === 'external' && leg.held && leg.hostAgentId === agentId;
}

// What several rules take, said once.

const AgentIdSchema = z.string().nullable();
export type AgentId = z.output<typeof AgentIdSchema>;

const OriginKindSchema = z.enum(['camera', 'publisher']).describe('Where the stream comes from.');
export type OriginKind = z.output<typeof OriginKindSchema>;

const HostAgentSchema = AgentIdSchema.describe('The connector running the gateway the leg arrives at: null for none.');
export type HostAgent = z.output<typeof HostAgentSchema>;

const FeedSchema = LegSchema.nullable().describe('The leg into the delivery that feeds it, as planned: null for none.');
export type Feed = z.output<typeof FeedSchema>;

export const PinnedCarrierRule = rule({
  id: 'carrier.pinned',
  title: 'Who sends a delivery that has a device pinned to it',
  description:
    'The device pinned to it: a connector, or another device such as a browser. One exception: what a publisher pushes to the gateway the pinned connector itself runs is the publisher’s to send, and the connector serves it at that gateway.',
  input: z.object({
    deviceId: z.string().describe('The device pinned to the delivery.'),
    isAgent: z.boolean().describe('Whether that device is one of the connectors.'),
    pushedToItsGateway: z
      .boolean()
      .describe("Whether the stream's publisher feeds the delivery, at the gateway the pinned device runs.")
  }),
  output: CarrierSchema,
  run: ({ deviceId, isAgent, pushedToItsGateway }) => {
    if (pushedToItsGateway) return EXTERNAL;
    const device: Carrier = { kind: 'device', id: deviceId };
    return isAgent ? byAgent(deviceId) : device;
  }
});
export type PinnedCarrierInput = rule.input<typeof PinnedCarrierRule>;
export type PinnedCarrierOutput = rule.output<typeof PinnedCarrierRule>;

export const CopyCarrierRule = rule({
  id: 'carrier.copy',
  title: 'Who sends a delivery that copies another',
  description:
    'A delivery that takes the stream from another delivery is sent by a connector that has that other delivery: the connector running the gateway it copies from, before the one running the gateway it arrives at, and of the two the first that has the stream itself. With neither having it, the first of them; with neither there, nobody.',
  input: z.object({ feed: FeedSchema, hostAgentId: HostAgentSchema }),
  output: CarrierSchema.nullable(),
  // The two agents placed to send it, in order; the first that has the feed, else the first, else nobody.
  run: ({ feed, hostAgentId }) => {
    const candidates = [feed?.hostAgentId ?? null, hostAgentId].flatMap(agentId => agentId ?? []);
    const having = candidates.find(agentId => feed?.runs === true && handledBy(feed, agentId));
    const chosen = having ?? candidates[0];
    return chosen === undefined ? null : byAgent(chosen);
  }
});
export type CopyCarrierInput = rule.input<typeof CopyCarrierRule>;
export type CopyCarrierOutput = rule.output<typeof CopyCarrierRule>;

export const OriginCarrierRule = rule({
  id: 'carrier.origin',
  title: 'Who sends a delivery that takes the stream straight from its camera or publisher',
  description:
    'What a publisher pushes is the publisher’s to send, wherever it lands: someone outside the organisation, given what to send to. A camera is pulled by the connector running the gateway the delivery arrives at; with no connector running it, nobody.',
  input: z.object({ origin: OriginKindSchema, hostAgentId: HostAgentSchema }),
  output: CarrierSchema.nullable(),
  run: ({ origin, hostAgentId }) => {
    if (origin === 'publisher') return EXTERNAL;
    return hostAgentId === null ? null : byAgent(hostAgentId);
  }
});
export type OriginCarrierInput = rule.input<typeof OriginCarrierRule>;
export type OriginCarrierOutput = rule.output<typeof OriginCarrierRule>;

const PinnedSchema = z
  .object({ deviceId: z.string(), isAgent: z.boolean() })
  .nullable()
  .describe('The device pinned to the delivery, and whether it is a connector: null for one nothing is pinned to.');
export type Pinned = z.output<typeof PinnedSchema>;

export const CarrierRule = rule({
  id: 'carrier',
  title: 'Who sends a delivery',
  description:
    'A pinned device, if one was pinned (`carrier.pinned`). Otherwise a delivery that copies another follows the one it copies (`carrier.copy`), and one that takes the stream straight from its camera or publisher follows that (`carrier.origin`).',
  input: z.object({
    pinned: PinnedSchema,
    fedByDelivery: z.boolean().describe('Whether another delivery feeds it, rather than the stream’s origin.'),
    feed: FeedSchema,
    origin: OriginKindSchema,
    hostAgentId: HostAgentSchema
  }),
  output: CarrierSchema.nullable(),
  // One of three rules, by what the delivery is: pinned, a copy, or fed by the origin.
  run: ({ pinned, fedByDelivery, feed, origin, hostAgentId }) => {
    if (pinned !== null) {
      const pushed = origin === 'publisher' && !fedByDelivery;
      return PinnedCarrierRule({ ...pinned, pushedToItsGateway: pushed && pinned.deviceId === hostAgentId });
    }
    if (fedByDelivery) return CopyCarrierRule({ feed, hostAgentId });
    return OriginCarrierRule({ origin, hostAgentId });
  }
});
export type CarrierInput = rule.input<typeof CarrierRule>;
export type CarrierOutput = rule.output<typeof CarrierRule>;

export const HeldRule = rule({
  id: 'held',
  title: 'Whether a connector serves a delivery at its own gateway or sends it on',
  description:
    'Served: it arrives at a gateway a connector of the organisation runs, and either that connector brings it there or a publisher pushes it there, so that connector serves it from that gateway. Otherwise it is sent on to a gateway someone else runs.',
  input: z.object({ carrier: CarrierSchema.nullable(), hostAgentId: HostAgentSchema }),
  output: z.boolean(),
  run: ({ carrier, hostAgentId }) => {
    if (hostAgentId === null) return false;
    return carrier?.kind === 'external' || carryingAgent(carrier) === hostAgentId;
  }
});
export type HeldInput = rule.input<typeof HeldRule>;
export type HeldOutput = rule.output<typeof HeldRule>;

export const ObserverRule = rule({
  id: 'observer',
  title: 'Who reports a delivery’s health',
  description:
    'The connector running its gateway, for a gateway whose connector can report on it. For a gateway known only by its relays’ stats or a stats page: the connector sending the delivery, when that connector runs a gateway, and otherwise the organisation’s oldest active connector, chosen from the topology alone so every connector works it out the same. Nobody, for a gateway nothing can report on.',
  input: z.object({
    observed: ObservationSchema,
    hostAgentId: HostAgentSchema,
    carrier: CarrierSchema.nullable(),
    carrierRunsGateway: z.boolean().describe('Whether the connector carrying it runs a gateway of its own.'),
    fallbackAgentId: AgentIdSchema.describe('The organisation’s oldest active connector: null with none.')
  }),
  output: ObserverSchema,
  // By how its gateway is watched: by nothing, by its host, or from a relay by the carrier or the oldest agent.
  run: ({ observed, hostAgentId, carrier, carrierRunsGateway, fallbackAgentId }) => {
    if (observed === 'none') return { means: observed, agentId: null };
    if (observed === 'hostAgent') return { means: observed, agentId: hostAgentId };
    const carrying = carrierRunsGateway ? carryingAgent(carrier) : null;
    return { means: observed, agentId: carrying ?? fallbackAgentId };
  }
});
export type ObserverInput = rule.input<typeof ObserverRule>;
export type ObserverOutput = rule.output<typeof ObserverRule>;

export const HeardSchema = z.object({
  says: z
    .enum(['reported', 'off', 'unknown'])
    .describe(
      '`reported`: someone is set to say how it is, so silence is a failure. `off`: it is not planned to run, so silence is not. `unknown`: it runs, but nothing is placed to say how.'
    ),
  why: z.string().nullable().describe('Why nothing is set to say how it is, in words: null while something is.')
});
/** Whether anything is set to say how a delivery is. */
export type Heard = z.output<typeof HeardSchema>;

export const HeardRule = rule({
  id: 'delivery.heard',
  title: 'Whether anything is set to report a delivery’s health',
  description:
    'A delivery the plan does not run is off: nobody is set to deliver it, so its silence is no failure. One that runs with a connector set to report its health (`observer`) is reported, and going quiet is a failure. One that runs with nobody placed to report on it, as when a publisher pushes to a relay that publishes no stats or the organisation has no active connector, is unknown: it may well be live, and nothing can say.',
  input: z.object({
    runs: z.boolean(),
    watchedBy: AgentIdSchema.describe('The connector the plan has watching it: null for none.')
  }),
  output: HeardSchema,
  run: ({ runs, watchedBy }) => {
    const off: Heard = { says: 'off', why: 'No connector is set to deliver it' };
    const unknown: Heard = { says: 'unknown', why: 'Nothing is set to report about it' };
    const reported: Heard = { says: 'reported', why: null };
    if (!runs) return off;
    return watchedBy === null ? unknown : reported;
  }
});
export type HeardInput = rule.input<typeof HeardRule>;
export type HeardOutput = rule.output<typeof HeardRule>;

const GatewayStandingSchema = z.object({
  gatewayId: z.string(),
  gatewayThere: z.boolean().describe('Whether the gateway is there at all.'),
  gatewayAccepts: z.boolean().describe('Whether the gateway is published to by any protocol.')
});
export type GatewayStanding = z.output<typeof GatewayStandingSchema>;

export const PlaceReasonsRule = rule({
  id: 'reasons.place',
  title: 'What about its sender or its gateway stops a delivery',
  description:
    'Its gateway is not there (`gateway_missing`). Nobody is placed to send it (`no_carrier`). The connector sending it runs no gateway, so has nothing to send from (`carrier_runs_no_gateway`). Its gateway is not published to, unless a connector serves the delivery there itself (`gateway_accepts_nothing`). Its gateway takes one stream at a time and an older delivery is already there (`gateway_holds_another`): the oldest keeps the place.',
  input: GatewayStandingSchema.extend({
    heldByAnother: z
      .boolean()
      .describe('Whether its gateway holds one delivery at a time, and an older delivery is already there.'),
    carrier: CarrierSchema.nullable(),
    carrierRunsGateway: z.boolean().describe('Whether the connector carrying it runs a gateway of its own.'),
    held: z.boolean()
  }),
  output: z.array(ReasonSchema),
  // Each reason is its own check, so the count is the count of reasons.
  run: ({ gatewayId, gatewayThere, gatewayAccepts, heldByAnother, carrier, carrierRunsGateway, held }) => {
    const reasons: Reason[] = [];
    const agentId = carryingAgent(carrier);
    if (!gatewayThere) reasons.push(reason('gateway_missing', gatewayId));
    if (carrier === null) reasons.push(reason('no_carrier'));
    if (agentId !== null && !carrierRunsGateway) reasons.push(reason('carrier_runs_no_gateway', agentId));
    if (gatewayThere && !gatewayAccepts && !held) reasons.push(reason('gateway_accepts_nothing', gatewayId));
    if (heldByAnother) reasons.push(reason('gateway_holds_another', gatewayId));
    return reasons;
  }
});
export type PlaceReasonsInput = rule.input<typeof PlaceReasonsRule>;
export type PlaceReasonsOutput = rule.output<typeof PlaceReasonsRule>;

export const FitReasonsRule = rule({
  id: 'reasons.fit',
  title: 'Whether a delivery is one its gateway and its pinned device can take',
  description:
    'A gateway that takes one stream at a time takes only what a publisher sends straight to it, or a copy of another delivery, which the connector holding that one sends on: not a camera’s stream from its source, or anything a device is pinned to send (`gateway_takes_publishers_only`). A camera pinned to send a delivery sends nothing (`pinned_cannot_send`). Neither lifts until the delivery is changed, so a write that would make one is refused (`delivery.refusal`).',
  input: z.object({
    gatewayId: z.string(),
    publishersOnly: z
      .boolean()
      .describe(
        'Whether the gateway takes one stream at a time, which a publisher sending straight to it, or a copy, fills.'
      ),
    publishedOrCopied: z
      .boolean()
      .describe(
        'Whether a publisher sends it straight to its gateway, or it copies another delivery: no camera’s stream from its source, and no device pinned.'
      ),
    pinnedCameraId: z.string().nullable().describe('The camera pinned to send it: null when what is pinned is none.')
  }),
  output: z.array(ReasonSchema),
  run: ({ gatewayId, publishersOnly, publishedOrCopied, pinnedCameraId }) => {
    const unfit = publishersOnly && !publishedOrCopied;
    const place = unfit ? [reason('gateway_takes_publishers_only', gatewayId)] : [];
    return pinnedCameraId === null ? place : [...place, reason('pinned_cannot_send', pinnedCameraId)];
  }
});
export type FitReasonsInput = rule.input<typeof FitReasonsRule>;
export type FitReasonsOutput = rule.output<typeof FitReasonsRule>;

export const FeedReasonsRule = rule({
  id: 'reasons.feed',
  title: 'What about the delivery it copies stops a delivery',
  description:
    'The delivery it copies is not there (`feed_missing`). The delivery it copies is at a gateway that takes one stream at a time, which nothing is sent on from (`feed_sends_nothing_on`). Its sender is a connector that does not have that delivery itself, since a connector sends on only what it serves or what is pushed to the gateway it runs (`feed_carried_elsewhere`). The delivery it copies does not run (`feed_not_running`). A copy sent by a device that is no connector is that device’s to supply.',
  input: z.object({
    feedId: z.string().describe('The delivery that feeds it.'),
    feed: FeedSchema,
    feedSendsOn: z.boolean().describe('Whether anything is sent on from the gateway of the delivery that feeds it.'),
    carrierAgentId: AgentIdSchema.describe('The connector carrying the copy: null when no connector does.')
  }),
  output: z.array(ReasonSchema),
  // The first of the four that holds, in the order they are given above.
  run: ({ feedId, feed, feedSendsOn, carrierAgentId }) => {
    if (feed === null) return [reason('feed_missing', feedId)];
    if (!feedSendsOn) return [reason('feed_sends_nothing_on', feedId)];
    if (carrierAgentId === null) return [];
    if (!handledBy(feed, carrierAgentId)) return [reason('feed_carried_elsewhere', feedId)];
    return feed.runs ? [] : [reason('feed_not_running', feedId)];
  }
});
export type FeedReasonsInput = rule.input<typeof FeedReasonsRule>;
export type FeedReasonsOutput = rule.output<typeof FeedReasonsRule>;

export const OriginReasonsRule = rule({
  id: 'reasons.origin',
  title: 'What about its camera or publisher stops a delivery',
  description:
    'Its camera is switched off (`camera_off`). Or it is a publisher’s stream that a connector was pinned to send: only the connector running the gateway a publisher pushes to takes what it pushes, and it then serves it rather than sends it (`publisher_needs_own_gateway`).',
  input: z.object({
    origin: OriginKindSchema,
    cameraId: z.string().nullable().describe('The camera, for a stream from one.'),
    cameraOn: z.boolean().describe('Whether the camera is switched on.'),
    carrierAgentId: AgentIdSchema.describe('The connector carrying the delivery: null when no connector does.')
  }),
  output: z.array(ReasonSchema),
  run: ({ origin, cameraId, cameraOn, carrierAgentId }) => {
    if (origin === 'camera') return cameraOn ? [] : [reason('camera_off', cameraId)];
    return carrierAgentId === null ? [] : [reason('publisher_needs_own_gateway', carrierAgentId)];
  }
});
export type OriginReasonsInput = rule.input<typeof OriginReasonsRule>;
export type OriginReasonsOutput = rule.output<typeof OriginReasonsRule>;

export const ProgrammeReasonsRule = rule({
  id: 'reasons.programme',
  title: 'What stops an output’s programme going somewhere',
  description:
    'Its output has no connector to make the programme (`no_agent`). To a gateway, for a preview: the gateway is not there (`gateway_missing`), is not published to (`gateway_accepts_nothing`), or takes one stream at a time, which no programme fills (`gateway_takes_publishers_only`). A channel it forwards to is the output’s own to reach, so nothing about the channel is known to stop it.',
  input: GatewayStandingSchema.extend({
    outputId: z.string(),
    agentId: AgentIdSchema.describe('The connector the output runs on: null for none.'),
    to: z.enum(['gateway', 'channel']).describe('A preview at a gateway, or a forward to a channel.'),
    publishersOnly: z
      .boolean()
      .describe('Whether the gateway takes one stream at a time, which an output’s programme never fills.')
  }),
  output: z.array(ReasonSchema),
  // No agent stops it wherever it goes; a gateway adds what stops a delivery to one.
  run: ({ outputId, agentId, to, gatewayId, gatewayThere, gatewayAccepts, publishersOnly }) => {
    const unmanned = agentId === null ? [reason('no_agent', outputId)] : [];
    if (to === 'channel') return unmanned;
    if (!gatewayThere) return [...unmanned, reason('gateway_missing', gatewayId)];
    if (publishersOnly) return [...unmanned, reason('gateway_takes_publishers_only', gatewayId)];
    return gatewayAccepts ? unmanned : [...unmanned, reason('gateway_accepts_nothing', gatewayId)];
  }
});
export type ProgrammeReasonsInput = rule.input<typeof ProgrammeReasonsRule>;
export type ProgrammeReasonsOutput = rule.output<typeof ProgrammeReasonsRule>;

/** How each permanent reason refuses a write, in the order the first that holds is the one said. */
const REFUSALS: readonly (readonly [ReasonCode, NonNullable<Refusal>])[] = [
  ['gateway_missing', 'invalid_reference'],
  ['feed_missing', 'invalid_reference'],
  ['pinned_cannot_send', 'invalid_reference'],
  ['gateway_takes_publishers_only', 'unsupported_delivery'],
  ['feed_sends_nothing_on', 'unsupported_delivery'],
  ['gateway_accepts_nothing', 'unsupported_delivery'],
  ['gateway_holds_another', 'in_use']
];

export const RefusalRule = rule({
  id: 'delivery.refusal',
  title: 'Whether a delivery or a preview may be made as asked',
  description:
    'A write is refused when the plan, made as if the write had happened, has a permanent reason against the leg it makes: one only changing or removing the delivery would lift. Something named that is not there, or a camera pinned to send (`gateway_missing`, `feed_missing`, `pinned_cannot_send`), before a delivery its gateway has no place for (`gateway_takes_publishers_only`, `feed_sends_nothing_on`, `gateway_accepts_nothing`), before a gateway that already holds another (`gateway_holds_another`). Reasons that may yet lift, such as a camera switched off or no active connector, refuse nothing: the delivery is made, and says why it does not run.',
  input: z.object({ reasons: z.array(ReasonSchema) }),
  output: RefusalSchema,
  run: ({ reasons }) => {
    const codes = new Set(reasons.filter(given => given.permanent).map(given => given.code));
    return REFUSALS.find(([code]) => codes.has(code))?.[1] ?? null;
  }
});
export type RefusalInput = rule.input<typeof RefusalRule>;
export type RefusalOutput = rule.output<typeof RefusalRule>;

const ChosenGatewaySchema = z.object({
  id: z.string(),
  onSite: z.boolean().describe('Whether a connector of the organisation runs it, on a network.'),
  capacity: z.enum(['one', 'many']).describe('Whether it holds one signal at a time, or any number.')
});
export type ChosenGateway = z.output<typeof ChosenGatewaySchema>;

export const DeliveryDefaultsRule = rule({
  id: 'delivery.defaults',
  title: 'What each of a new stream’s deliveries takes the stream from, and which device is pinned to send it',
  description:
    'Deliveries on site (at a gateway a connector runs on a network) come first, each taking the stream straight from its camera or publisher. Any other copies the first on-site delivery, if there is one, and that gateway’s connector sends it on. With none: a camera’s takes the stream from the camera and is pinned to the active connector of the camera’s network, the only device placed to pull it; a publisher’s takes it from its publisher. A gateway that takes one stream at a time is where a publisher sends, so its delivery takes the stream from the publisher and is never pinned. A device a publisher’s stream is to be published by is pinned to each delivery that takes the stream from the publisher, except at a gateway that takes one stream at a time.',
  input: z.object({
    origin: OriginKindSchema,
    cameraAgentId: AgentIdSchema.describe(
      'The active connector of the camera’s network: null with none, or no camera.'
    ),
    publisherDeviceId: z
      .string()
      .nullable()
      .describe('The device a publisher’s stream is published by, if one is named.'),
    gateways: z.array(ChosenGatewaySchema).describe('The gateways chosen, in the order chosen, each once.')
  }),
  output: z.array(ProposedDeliverySchema),
  // On site first, each fed by the origin; then the rest, by what the gateway holds and whether anything on site feeds it.
  run: ({ origin, cameraAgentId, publisherDeviceId, gateways }) => {
    const publisher = origin === 'publisher' ? publisherDeviceId : null;
    const site = gateways.filter(gateway => gateway.onSite);
    const feeder = site[0];
    const local = site.map(gateway => ({ gatewayId: gateway.id, feedGatewayId: null, pinnedDeviceId: publisher }));
    const puller = origin === 'camera' ? cameraAgentId : publisher;
    const elsewhere = gateways
      .filter(gateway => !gateway.onSite)
      .map(gateway => {
        if (gateway.capacity === 'one') return { gatewayId: gateway.id, feedGatewayId: null, pinnedDeviceId: null };
        if (feeder !== undefined) return { gatewayId: gateway.id, feedGatewayId: feeder.id, pinnedDeviceId: null };
        return { gatewayId: gateway.id, feedGatewayId: null, pinnedDeviceId: puller };
      });
    return [...local, ...elsewhere];
  }
});
export type DeliveryDefaultsInput = rule.input<typeof DeliveryDefaultsRule>;
export type DeliveryDefaultsOutput = rule.output<typeof DeliveryDefaultsRule>;

/** The gateway on the internet a reader or a publisher is sent to before any other. */
export const PREFERRED_INTERNET_GATEWAY = 'conservationtv';

export const CameraStreamGatewaysRule = rule({
  id: 'stream.defaults',
  title: 'Where a new camera’s stream is delivered',
  description:
    'A camera comes with its stream, delivered without anyone choosing: to the first gateway on site on the camera’s network (one a connector of the organisation runs there), so it can be read on that network, and to conservation.tv, so it can be watched anywhere. A camera on no network, or on one with no gateway on site, has the delivery to conservation.tv alone. What each delivery takes the stream from, and who sends it, is then `delivery.defaults`.',
  input: z.object({
    cameraNetworkId: z.string().nullable().describe('The network the camera is on: null for none.'),
    gateways: z
      .array(
        z.object({
          id: z.string(),
          networkId: z.string().nullable().describe('The network the gateway is on: null on the internet.'),
          onSite: z.boolean().describe('Whether a connector of the organisation runs it, on a network.')
        })
      )
      .describe('The organisation’s gateways, oldest first.')
  }),
  output: z.array(z.string()).describe('The gateways to deliver it to, in the order they are made.'),
  run: ({ cameraNetworkId, gateways }) => {
    const local = gateways.find(gateway => gateway.onSite && gateway.networkId === cameraNetworkId);
    return local === undefined || cameraNetworkId === null
      ? [PREFERRED_INTERNET_GATEWAY]
      : [local.id, PREFERRED_INTERNET_GATEWAY];
  }
});
export type CameraStreamGatewaysInput = rule.input<typeof CameraStreamGatewaysRule>;
export type CameraStreamGatewaysOutput = rule.output<typeof CameraStreamGatewaysRule>;

export const OnwardDeliveryRule = rule({
  id: 'delivery.onward',
  title: 'Whether going live somewhere adds a delivery onward',
  description:
    'A publisher who goes live at a gateway on site (one a connector runs on a network) is read from conservation.tv, so the stream also gets a delivery there, copying the one on site, which that gateway’s connector sends on. Not when it has one already, nor when it goes live at conservation.tv itself or at any gateway off site, where nothing is placed to send it on.',
  input: z.object({
    gatewayId: z.string().describe('The gateway the publisher goes live at.'),
    onSite: z.boolean().describe('Whether a connector runs it on a network.'),
    fedAlready: z.boolean().describe('Whether the stream already has a delivery onward fed by this one.')
  }),
  output: z
    .object({ gatewayId: z.string().describe('The gateway the delivery onward is at.') })
    .nullable()
    .describe('The delivery to add, fed by the one gone live at: null for none.'),
  run: ({ gatewayId, onSite, fedAlready }) => {
    if (gatewayId === PREFERRED_INTERNET_GATEWAY || !onSite || fedAlready) return null;
    return { gatewayId: PREFERRED_INTERNET_GATEWAY };
  }
});
export type OnwardDeliveryInput = rule.input<typeof OnwardDeliveryRule>;
export type OnwardDeliveryOutput = rule.output<typeof OnwardDeliveryRule>;

/** Where a gateway is, as reaching it is decided. */
interface Placed {
  gatewayId: string;
  networkId: string | null;
}

/** Who is reaching it: the network they are on, and the one gateway they read from, if they name one. */
interface Reaching {
  networkId: string | null;
  inputGatewayId: string | null;
}

/**
 * Whether a reader reaches a gateway, and may read there: one on the internet, or on the reader's own network; and,
 * for a reader that reads from one gateway, only that one.
 */
export function reachable(placed: Placed, reader: Reaching): boolean {
  if (reader.inputGatewayId !== null && placed.gatewayId !== reader.inputGatewayId) return false;
  return placed.networkId === null || placed.networkId === reader.networkId;
}

/** How near a reachable gateway is: the caller's own network, then conservation.tv, then the rest of the internet. */
function nearness(placed: Placed): number {
  if (placed.networkId !== null) return 0;
  return placed.gatewayId === PREFERRED_INTERNET_GATEWAY ? 1 : 2;
}

const DeliveryCandidateSchema = z.object({
  deliveryId: z.string(),
  gatewayId: z.string(),
  networkId: z.string().nullable().describe('The network its gateway is on: null on the internet.'),
  offers: z.array(z.string()).describe('The protocols its gateway is read by.'),
  failing: z.boolean().describe('Whether the delivery is failing by its own state: false where that is not asked.'),
  live: z
    .boolean()
    .nullable()
    .describe('Whether its gateway says it is live now: null where the gateway cannot say, or it is not asked.')
});
export type DeliveryCandidate = z.output<typeof DeliveryCandidateSchema>;

const ChosenProtocolSchema = z.string().describe('The first protocol the caller named that the gateway speaks.');
export type ChosenProtocol = z.output<typeof ChosenProtocolSchema>;

export const ChooseDeliveryRule = rule({
  id: 'route.delivery',
  title: 'Which delivery of a stream a reader reads',
  description:
    'Of the deliveries on gateways the reader reaches (the internet, and its own network; only its one input gateway, if it names one) that are read by a protocol it named: those not known to be offline before those that are, then those not failing, then the nearest (its own network, then conservation.tv, then the rest of the internet), then by its order of protocols, then the oldest. None, when it reaches none it can play.',
  input: z.object({
    networkId: z.string().nullable().describe('The network the reader is on: null for the internet alone.'),
    inputGatewayId: z.string().nullable().describe('The one gateway the reader reads from, if it names one.'),
    protocols: z.array(z.string()).describe('The protocols the reader plays, in its order of preference.'),
    candidates: z.array(DeliveryCandidateSchema).describe("The stream's deliveries, oldest first.")
  }),
  output: z.object({ deliveryId: z.string(), protocol: ChosenProtocolSchema }).nullable(),
  // Reached and playable, then ranked by each criterion in turn until one tells two apart.
  run: ({ networkId, inputGatewayId, protocols, candidates }) => {
    const readable = candidates.flatMap((candidate, order) => {
      if (!reachable(candidate, { networkId, inputGatewayId })) return [];
      const preference = protocols.findIndex(protocol => candidate.offers.includes(protocol));
      return preference === -1 ? [] : [{ candidate, preference, order }];
    });
    const [chosen] = readable.sort(
      // Each criterion in turn, in the order the description gives, until one tells the two apart.
      (a, b) =>
        Number(a.candidate.live === false) - Number(b.candidate.live === false) ||
        Number(a.candidate.failing) - Number(b.candidate.failing) ||
        nearness(a.candidate) - nearness(b.candidate) ||
        a.preference - b.preference ||
        a.order - b.order
    );
    const protocol = chosen === undefined ? undefined : protocols[chosen.preference];
    if (chosen === undefined || protocol === undefined) return null;
    return { deliveryId: chosen.candidate.deliveryId, protocol };
  }
});
export type ChooseDeliveryInput = rule.input<typeof ChooseDeliveryRule>;
export type ChooseDeliveryOutput = rule.output<typeof ChooseDeliveryRule>;

const IngestCandidateSchema = z.object({
  gatewayId: z.string(),
  networkId: z.string().nullable().describe('The network the gateway is on: null on the internet.'),
  accepts: z.array(z.string()).describe('The protocols the gateway is published to by, that it has a server for now.')
});
export type IngestCandidate = z.output<typeof IngestCandidateSchema>;

export const ChooseIngestRule = rule({
  id: 'route.ingest',
  title: 'Which gateway someone going live publishes to',
  description:
    'As a reader’s delivery is chosen: of the gateways the publisher reaches (the internet, and the network it says it is on) that are published to by a protocol it named, the one on its own network first, then conservation.tv, then any other on the internet; then by its order of protocols; then the order given, oldest first. None, when it reaches none it can send to.',
  input: z.object({
    networkId: z.string().nullable().describe('The network the publisher says it is on: null for the internet.'),
    protocols: z.array(z.string()).describe('The protocols the publisher can send, in its order of preference.'),
    candidates: z
      .array(IngestCandidateSchema)
      .describe('The gateways it could publish to, in the order to prefer them.')
  }),
  output: z.object({ gatewayId: z.string(), protocol: ChosenProtocolSchema }).nullable(),
  // Reached and sendable, then ranked: nearest, then the preferred protocol, then the order given.
  run: ({ networkId, protocols, candidates }) => {
    const sendable = candidates.flatMap((candidate, order) => {
      if (candidate.networkId !== null && candidate.networkId !== networkId) return [];
      const preference = protocols.findIndex(protocol => candidate.accepts.includes(protocol));
      return preference === -1 ? [] : [{ candidate, preference, order }];
    });
    const [chosen] = sendable.sort(
      (a, b) => nearness(a.candidate) - nearness(b.candidate) || a.preference - b.preference || a.order - b.order
    );
    const protocol = chosen === undefined ? undefined : protocols[chosen.preference];
    if (chosen === undefined || protocol === undefined) return null;
    return { gatewayId: chosen.candidate.gatewayId, protocol };
  }
});
export type ChooseIngestInput = rule.input<typeof ChooseIngestRule>;
export type ChooseIngestOutput = rule.output<typeof ChooseIngestRule>;

const RouteCandidateSchema = z.object({
  deliveryId: z.string(),
  gatewayId: z.string(),
  networkId: z.string().nullable().describe('The network its gateway is on: null on the internet.'),
  offers: z.array(ProtocolSchema).describe('The protocols its gateway is read by.')
});
export type RouteCandidate = z.output<typeof RouteCandidateSchema>;

export const ReaderRouteRule = rule({
  id: 'route.reader',
  title: 'How a reader would read a stream, or why it cannot',
  description:
    'The delivery `route.delivery` chooses for the reader, were every delivery healthy and live: what is observed is left out, so this is known from the topology alone. With none: `undelivered` when the stream has no delivery, `unreachable` when the reader reaches none, `unplayable` when those it reaches offer nothing it plays.',
  input: z.object({
    streamId: z.string(),
    reader: ReaderSchema,
    networkId: z.string().nullable().describe('The network the reader is on: null for the internet alone.'),
    inputGatewayId: z.string().nullable().describe('The one gateway the reader reads from, if it names one.'),
    plays: z.array(ProtocolSchema).describe('The protocols the reader plays, in its order of preference.'),
    candidates: z
      .array(RouteCandidateSchema)
      .describe("The stream's deliveries whose gateways are there, oldest first.")
  }),
  output: RouteSchema,
  // The delivery chosen, or which of the three reasons there is none.
  run: ({ streamId, reader, networkId, inputGatewayId, plays, candidates }) => {
    const chosen = ChooseDeliveryRule({
      networkId,
      inputGatewayId,
      protocols: plays,
      candidates: candidates.map(candidate => ({ ...candidate, failing: false, live: null }))
    });
    if (chosen !== null) {
      const protocol = plays.find(played => played === chosen.protocol) ?? null;
      return { streamId, reader, deliveryId: chosen.deliveryId, protocol, reason: null };
    }
    const reached = candidates.some(candidate => reachable(candidate, { networkId, inputGatewayId }));
    const none: Route['reason'] = candidates.length === 0 ? 'undelivered' : 'unreachable';
    const reason: Route['reason'] = reached ? 'unplayable' : none;
    return { streamId, reader, deliveryId: null, protocol: null, reason };
  }
});
export type ReaderRouteInput = rule.input<typeof ReaderRouteRule>;
export type ReaderRouteOutput = rule.output<typeof ReaderRouteRule>;

export const DutyRule = rule({
  id: 'agent.duty',
  title: 'What a connector does for a delivery',
  description:
    'A connector has a duty by a delivery that runs and that it sends, or that a publisher pushes to the gateway it runs. At its own gateway, it serves the delivery there: from the camera it pulls, from the publisher that pushes it, or from another delivery it already has. Otherwise it sends it to the delivery’s gateway: straight from the camera, or from the delivery it has that this one copies. A copy is read from the nearest delivery up its chain that the connector has itself, since one it only sends on is not at its gateway to read.',
  input: z.object({
    leg: LegSchema,
    agentId: z.string(),
    readsDeliveryId: z
      .string()
      .nullable()
      .describe(
        'For a copy: the nearest delivery up its chain that the connector has at its own gateway, or pulls. Null otherwise.'
      )
  }),
  output: DutySchema.omit({ decisions: true }).nullable(),
  // No duty unless the agent has the leg and it runs; then what it takes it from, and whether it holds or sends it.
  run: ({ leg, agentId, readsDeliveryId }) => {
    if (leg.signal.kind !== 'stream' || !leg.runs || !handledBy(leg, agentId)) return null;
    const copied: DutySource = { kind: 'delivery', id: readsDeliveryId };
    const pushed: DutySource = { kind: 'publisher', id: null };
    const pulled: DutySource = { kind: 'camera', id: leg.from.id };
    const origin = leg.from.kind === 'camera' ? pulled : pushed;
    const does: Duty['does'] = leg.held ? 'hold' : 'send';
    return {
      deliveryId: leg.id,
      streamId: leg.signal.id,
      does,
      source: leg.from.kind === 'delivery' ? copied : origin,
      gatewayId: leg.gatewayId,
      accepts: leg.held ? [] : leg.accepts
    };
  }
});
export type DutyInput = rule.input<typeof DutyRule>;
export type DutyOutput = rule.output<typeof DutyRule>;

/**
 * Every rule the plan is made of: what `plan.rules.list` documents, and what a leg's decisions name. A rule left out
 * of this list is one nobody can look up.
 */
export const PLAN_RULES = [
  CarrierRule,
  PinnedCarrierRule,
  CopyCarrierRule,
  OriginCarrierRule,
  HeldRule,
  ObserverRule,
  HeardRule,
  PlaceReasonsRule,
  FitReasonsRule,
  FeedReasonsRule,
  OriginReasonsRule,
  ProgrammeReasonsRule,
  DeliveryDefaultsRule,
  CameraStreamGatewaysRule,
  OnwardDeliveryRule,
  RefusalRule,
  ChooseDeliveryRule,
  ChooseIngestRule,
  ReaderRouteRule,
  DutyRule,
  ServeDutiesRule
] as const;
