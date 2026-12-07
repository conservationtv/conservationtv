import type {
  AgentFact,
  DeliveryFact,
  Facts,
  GatewayFact,
  GatewayRecord,
  OutputFact,
  StreamFact
} from '../../src/plan/facts.ts';
import type { Reason, ReasonCode } from '../../src/plan/schemas.ts';

export const SITE: GatewayRecord = {
  accepts: ['rtsps', 'rtmps', 'webrtc'],
  offers: ['rtsps', 'rtmps', 'hls', 'webrtc'],
  capacity: 'many',
  host: 'agent',
  observed: 'hostAgent'
};
export const PLATFORM: GatewayRecord = {
  accepts: ['moq'],
  offers: ['moq'],
  capacity: 'many',
  host: 'platform',
  observed: 'stats'
};
export const RELAY: GatewayRecord = {
  accepts: ['srt', 'srtla', 'rist', 'rtmp'],
  offers: ['srt'],
  capacity: 'one',
  host: 'hosted',
  observed: 'statsPage'
};

export const hideAgent: AgentFact = { id: 'agent-hide', name: 'Hide agent', networkId: 'hide', active: true };
export const hideGateway: GatewayFact = { id: 'gateway-hide', name: 'Hide', networkId: 'hide', record: SITE };
export const conservationtv: GatewayFact = {
  id: 'conservationtv',
  name: 'conservation.tv',
  networkId: null,
  record: PLATFORM
};
export const relay: GatewayFact = { id: 'relay', name: 'Backpack relay', networkId: null, record: RELAY };

export function delivery(id: string, gatewayId: string, overrides: Partial<DeliveryFact> = {}): DeliveryFact {
  return { id, gatewayId, feedDeliveryId: null, pinnedDeviceId: null, ...overrides };
}

/** A camera's stream: its camera is switched on unless said otherwise. */
export function cameraStream(id: string, deliveries: DeliveryFact[], enabled = true): StreamFact {
  return { id, name: id, origin: { kind: 'camera', deviceId: `camera-${id}`, networkId: 'hide', enabled }, deliveries };
}

export function publisherStream(id: string, deliveries: DeliveryFact[]): StreamFact {
  return { id, name: id, origin: { kind: 'publisher' }, deliveries };
}

export function output(id: string, overrides: Partial<OutputFact> = {}): OutputFact {
  return { id, name: id, agentId: null, inputGatewayId: null, previews: [], forwards: [], ...overrides };
}

export function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    organisationId: 'organisation',
    agents: [hideAgent],
    cameraIds: [],
    gateways: [conservationtv, hideGateway, relay],
    streams: [],
    outputs: [],
    ...overrides
  };
}

export const stops = (code: ReasonCode, about: string | null = null): Reason => ({ code, about, permanent: false });

export const forbids = (code: ReasonCode, about: string | null = null): Reason => ({ code, about, permanent: true });
