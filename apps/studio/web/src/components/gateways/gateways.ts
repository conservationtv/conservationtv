import type { Gateway } from '@conservationtv/studio-sdk';
import { z } from 'zod';

import type { GatewayInput, RelayGatewayInput } from '@/forms/schemas';
import type { GatewayName } from '@/components/streams/local-read';

// What the studio knows about gateways, in words: their kinds, the protocols a MediaMTX gateway serves, and the URL
// overrides its settings keep (apps/studio/api/src/gateways/).

/** The built-in gateway every organisation has, by its slug: the only one readers reach over MoQ. */
export const CONSERVATIONTV_GATEWAY = 'conservationtv';

/** A gateway as the organisation's list carries it: a built-in one, or one of its own. */
export type ListedGateway = Gateway['gateways'][number];

/** A protocol a MediaMTX gateway serves, and what it is called. */
interface GatewayProtocol {
  protocol: 'webrtc' | 'rtsp' | 'rtsps' | 'rtmp' | 'rtmps' | 'hls';
  label: string;
}

/** The protocols a MediaMTX gateway is published to and read by. */
export const GATEWAY_PROTOCOLS = [
  { protocol: 'webrtc', label: 'WebRTC' },
  { protocol: 'rtsp', label: 'RTSP' },
  { protocol: 'rtsps', label: 'RTSPS' },
  { protocol: 'rtmp', label: 'RTMP' },
  { protocol: 'rtmps', label: 'RTMPS' },
  { protocol: 'hls', label: 'HLS' }
] as const satisfies readonly GatewayProtocol[];

/** What a protocol is called, or the protocol itself for one the studio doesn't know. */
export function protocolLabelOf(protocol: string): string {
  return GATEWAY_PROTOCOLS.find(candidate => candidate.protocol === protocol)?.label ?? protocol;
}

/**
 * The gateway's hostname and the address its DNS record points at (the agent's preferred one), once it is one of the
 * organisation's own and has a hostname: how its readers reach it by name, or at that address.
 */
export function gatewayNameOf(gateway: ListedGateway | undefined): GatewayName | null {
  if (!gateway || !('tls' in gateway) || !gateway.tls) return null;
  return { hostname: gateway.tls.hostname, address: gateway.tls.address };
}

/** The kind of an IRLrelays relay: one stream at a time, published to only when it is named. */
export const IRLRELAYS_KIND = 'irlrelays';

/** Why the API refuses a relay's addresses (`conflict`): one relay is one gateway, however many times it is entered. */
export const RELAY_REGISTERED = 'That relay is already one of your gateways.';

/** Whether the gateway is an IRLrelays relay. */
export function isRelayGateway(gateway: ListedGateway): boolean {
  return gateway.kind === IRLRELAYS_KIND;
}

/** What a kind of gateway is called. */
export function gatewayKindLabelOf(kind: string): string {
  if (kind === 'mediamtx') return 'MediaMTX';
  if (kind === 'moq-relay') return 'MoQ relay';
  if (kind === IRLRELAYS_KIND) return 'IRLrelays';
  return kind;
}

/** A MediaMTX gateway's settings, as far as the studio reads them: its URL overrides by protocol. */
const MediamtxSettingsSchema = z
  .object({
    urls: z
      .object({
        webrtc: z.string().optional(),
        rtsp: z.string().optional(),
        rtsps: z.string().optional(),
        rtmp: z.string().optional(),
        rtmps: z.string().optional(),
        hls: z.string().optional()
      })
      .default({})
  })
  .catch({ urls: {} });
export type MediamtxSettings = z.output<typeof MediamtxSettingsSchema>;

/** A URL override: which protocol, and the URL used in place of what the gateway's agent registers. */
export interface GatewayOverride {
  protocol: string;
  label: string;
  url: string;
}

/** The gateway's URL overrides, in protocol order: none for a gateway that uses what its agent registers. */
export function gatewayOverridesOf(gateway: ListedGateway): GatewayOverride[] {
  const { urls } = MediamtxSettingsSchema.parse(gateway.settings);
  return GATEWAY_PROTOCOLS.flatMap(({ protocol, label }) => {
    const url = urls[protocol];
    return url === undefined ? [] : [{ protocol, label, url }];
  });
}

/** A new gateway's addresses, before any is given. */
export const EMPTY_URLS: GatewayInput['urls'] = { webrtc: '', rtsp: '', rtsps: '', rtmp: '', rtmps: '', hls: '' };

/** A gateway as its form starts from it: every protocol's override, empty where it has none. */
export function gatewayInputOf(gateway: ListedGateway): GatewayInput {
  const { urls } = MediamtxSettingsSchema.parse(gateway.settings);
  return {
    name: gateway.name,
    networkId: gateway.networkId ?? '',
    urls: {
      webrtc: urls.webrtc ?? '',
      rtsp: urls.rtsp ?? '',
      rtsps: urls.rtsps ?? '',
      rtmp: urls.rtmp ?? '',
      rtmps: urls.rtmps ?? '',
      hls: urls.hls ?? ''
    }
  };
}

/** One of what a relay's dashboard gives, as its form asks for it. */
interface RelayField {
  name: Exclude<keyof RelayGatewayInput, 'name'>;
  label: string;
  placeholder: string;
}

/** What a relay's dashboard gives, in the order its form asks for them: where it is published to, then read from. */
export const RELAY_FIELDS = [
  { name: 'srtla', label: 'SRTLA', placeholder: 'srtla://…:4002?streamid=…' },
  { name: 'srt', label: 'SRT', placeholder: 'srt://…' },
  { name: 'rist', label: 'RIST', placeholder: 'rist://…' },
  { name: 'rtmpServer', label: 'RTMP server', placeholder: 'rtmp://…' },
  { name: 'rtmpStreamKey', label: 'RTMP stream key', placeholder: '' },
  { name: 'playback', label: 'OBS playback URL', placeholder: 'srt://…:4000?streamid=…' },
  { name: 'stats', label: 'NOALBS stats URL', placeholder: 'https://…' }
] as const satisfies readonly RelayField[];

/** A relay's form, before anything is copied into it: its credentials are never read back, so editing starts here too. */
export const EMPTY_RELAY: RelayGatewayInput = {
  name: '',
  srtla: '',
  srt: '',
  rist: '',
  rtmpServer: '',
  rtmpStreamKey: '',
  playback: '',
  stats: ''
};
