import type { Protocol } from '@conservationtv/protocols';

export type GatewayHost = 'platform' | 'agent' | 'hosted';

export type Observation = 'hostAgent' | 'stats' | 'statsPage' | 'none';

export interface GatewayRecord {
  /** The protocols it is published to by: none for one nothing sends to. */
  accepts: readonly Protocol[];
  offers: readonly Protocol[];
  /** Whether it holds one signal at a time, or any number. */
  capacity: 'one' | 'many';
  host: GatewayHost;
  observed: Observation;
}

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

export interface PreviewFact {
  id: string;
  gatewayId: string;
}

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
