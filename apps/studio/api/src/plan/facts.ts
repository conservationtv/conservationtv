import type { Protocol } from '@conservationtv/protocols';

// What the plan is made from (src/plan/plan.ts): an organisation's topology as plain data, read once
// (src/plan/load.ts). Nothing here holds a secret, a name of an implementation, or anything observed: the same facts
// always make the same plan, and a plan may be shown to any member.

/** Who runs a gateway: the deployment, the active agent of the network it is on, or someone else on the internet. */
export type GatewayHost = 'platform' | 'agent' | 'hosted';

/**
 * How a delivery at a gateway is watched: by the agent that runs the gateway, from stats its relays publish, from a
 * stats page an agent polls, or by nothing.
 */
export type Observation = 'hostAgent' | 'stats' | 'statsPage' | 'none';

/**
 * What a gateway is, as the plan reads it. A kind's provider says so once (`recordOf`, src/gateways/index.ts), and
 * nothing in the plan asks what kind a gateway is.
 */
export interface GatewayRecord {
  /** The protocols it is published to by: none for one nothing sends to. */
  accepts: readonly Protocol[];
  /** The protocols it is read by: none for one nothing reads, such as a channel. */
  offers: readonly Protocol[];
  /** Whether it holds one signal at a time, or any number. */
  capacity: 'one' | 'many';
  host: GatewayHost;
  observed: Observation;
}

/** A gateway: built in, or one of the organisation's. */
export interface GatewayFact {
  id: string;
  name: string;
  /** The network it is on: null on the internet. */
  networkId: string | null;
  record: GatewayRecord;
}

/** An agent, which serves one network and is at most one network's active agent. */
export interface AgentFact {
  id: string;
  name: string;
  networkId: string;
  active: boolean;
}

/** Where a stream comes from: a camera an agent pulls, or a publisher (a person's device or encoder) that pushes it. */
export type Origin = CameraOrigin | PublisherOrigin;

export interface CameraOrigin {
  kind: 'camera';
  deviceId: string;
  /** The network the camera is on: null for a source on none. */
  networkId: string | null;
  /** Whether the camera is switched on: false for one that is off, or a source that is no camera at all. */
  enabled: boolean;
}

export interface PublisherOrigin {
  kind: 'publisher';
}

/** A signal at a gateway, as it was made: what feeds it, and who was told to carry it there, if anyone was. */
export interface DeliveryFact {
  id: string;
  gatewayId: string;
  /** The delivery of the same stream it is fed by: null for one fed by the stream's origin. */
  feedDeliveryId: string | null;
  /** The device pinned to carry it: null for one the plan chooses. */
  pinnedDeviceId: string | null;
  /** Set on a delivery that is only proposed, not made: it is newer than every delivery there is. */
  proposed?: true;
}

/** A stream, with its deliveries oldest first. */
export interface StreamFact {
  id: string;
  name: string;
  origin: Origin;
  deliveries: DeliveryFact[];
}

/** An output's programme at a gateway, for its members to watch. */
export interface PreviewFact {
  id: string;
  gatewayId: string;
}

/** An output's programme sent to a channel. */
export interface ForwardFact {
  id: string;
  channelId: string;
  enabled: boolean;
}

/** An output: one programme, mixed by the agent it runs on, if it has one. */
export interface OutputFact {
  id: string;
  name: string;
  agentId: string | null;
  /** The one gateway it reads every stream from, when it names one: null when each read chooses. */
  inputGatewayId: string | null;
  previews: PreviewFact[];
  forwards: ForwardFact[];
}

/**
 * An organisation's topology. Every list is in a fixed order (agents, gateways, streams and outputs by ID, a stream's
 * deliveries oldest first), so the plan made from it is too.
 */
export interface Facts {
  organisationId: string;
  agents: AgentFact[];
  /** The organisation's cameras, by device ID: a camera sends nothing, so one pinned to a delivery cannot send it. */
  cameraIds: string[];
  gateways: GatewayFact[];
  streams: StreamFact[];
  outputs: OutputFact[];
}

/**
 * Whether a gateway is on site: an agent of the organisation runs it, on one of its networks. Where a camera is pulled
 * to first, where a publisher on that network sends, and what sends a stream on to the internet. The one definition:
 * the plan, going live and the studio's forms all read this.
 */
export const isOnSite = (host: GatewayHost, networkId: string | null) => host === 'agent' && networkId !== null;
