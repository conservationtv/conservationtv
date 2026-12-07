import { PROTOCOLS, type Protocol } from '@conservationtv/protocols';
import type { GatewayListV1Output } from '@conservationtv/studio-sdk/versions';
import { z } from 'zod';

import type { CloudflareMoqGatewayInput, GatewayInput, RelayGatewayInput } from '@/forms/schemas';
import type { GatewayName } from '@/components/streams/local-read';

// What the studio knows about gateways, in words: their kinds, the protocols a MediaMTX gateway serves, and the URL
// overrides its settings keep (apps/studio/api/src/gateways/). What a protocol is called is the protocol vocabulary's
// (`@conservationtv/protocols`).

export { protocolLabelOf } from '@conservationtv/protocols';

/** The built-in gateway every organisation has, by its slug: the only one readers reach over MoQ. */
export const CONSERVATIONTV_GATEWAY = 'conservationtv';

/**
 * A gateway as the organisation's list carries it, at the version the studio reads it by and as the topology carries
 * it: a built-in one, or one of its own.
 */
export type ListedGateway = GatewayListV1Output['gateways'][number];

/** The protocols a MediaMTX gateway is published to and read by, whose servers its settings may override. */
const MEDIAMTX_PROTOCOLS = ['webrtc', 'rtsp', 'rtsps', 'rtmp', 'rtmps', 'hls'] as const satisfies readonly Protocol[];

/** A protocol a MediaMTX gateway serves, and what it is called. */
interface GatewayProtocol<P extends Protocol> {
  protocol: P;
  label: string;
}

/** The protocols a MediaMTX gateway is published to and read by, each with what it is called. */
export const GATEWAY_PROTOCOLS = MEDIAMTX_PROTOCOLS.map(
  (protocol): GatewayProtocol<(typeof MEDIAMTX_PROTOCOLS)[number]> => ({ protocol, label: PROTOCOLS[protocol].label })
);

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

/** The kind of a Cloudflare MoQ relay: one in the organisation's own Cloudflare account, read over MoQ. */
export const CLOUDFLARE_MOQ_KIND = 'cloudflare/moq';

/** Why the API refuses a Cloudflare relay's tokens (`conflict`): one relay is one gateway. */
export const CLOUDFLARE_RELAY_REGISTERED = 'That relay is already one of your gateways.';

/** Whether the gateway is a Cloudflare MoQ relay. */
export function isCloudflareMoqGateway(gateway: ListedGateway): boolean {
  return gateway.kind === CLOUDFLARE_MOQ_KIND;
}

/** The kinds of gateway read over MoQ: conservation.tv's relays, and a Cloudflare MoQ relay. */
const MOQ_KINDS: readonly string[] = ['moq-relay', CLOUDFLARE_MOQ_KIND];

/** Whether the gateway is read over MoQ, so a delivery there is watched with the MoQ player. */
export function isReadByMoq(gateway: ListedGateway | undefined): boolean {
  return gateway !== undefined && MOQ_KINDS.includes(gateway.kind);
}

/** What a kind of gateway is called. */
export function gatewayKindLabelOf(kind: string): string {
  if (kind === 'mediamtx') return 'MediaMTX';
  if (kind === 'moq-relay') return 'MoQ relay';
  if (kind === IRLRELAYS_KIND) return 'IRLrelays';
  if (kind === CLOUDFLARE_MOQ_KIND) return 'Cloudflare MoQ';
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
  name: Exclude<keyof RelayGatewayInput, 'name' | 'protocol'>;
  label: string;
  placeholder: string;
}

/**
 * What a relay's dashboard gives, in the order its form asks for them: a pair by protocol, each where it is published
 * to and then where that is read, as a relay is read by the protocol it is published by; then its stats URL.
 */
export const RELAY_FIELDS = [
  { name: 'srtla', label: 'SRTLA', placeholder: 'srtla://…:4002?streamid=…' },
  { name: 'srt', label: 'SRT', placeholder: 'srt://…' },
  { name: 'srtRead', label: 'SRT playback URL', placeholder: 'srt://…:4000?streamid=…' },
  { name: 'rtmpServer', label: 'RTMP server', placeholder: 'rtmp://…' },
  { name: 'rtmpStreamKey', label: 'RTMP stream key', placeholder: '' },
  { name: 'rtmpRead', label: 'RTMP playback URL', placeholder: 'rtmp://…' },
  { name: 'stats', label: 'NOALBS stats URL', placeholder: 'https://…' }
] as const satisfies readonly RelayField[];

/** The pairs a relay can be used by, as its form offers them. */
export const RELAY_PROTOCOLS = [
  { protocol: 'srt', label: 'SRT (published by SRT or SRTLA)' },
  { protocol: 'rtmp', label: 'RTMP' }
] as const;

/** A relay's form, before anything is copied into it: its credentials are never read back, so editing starts here too. */
export const EMPTY_RELAY: RelayGatewayInput = {
  name: '',
  protocol: 'srt',
  srtla: '',
  srt: '',
  srtRead: '',
  rtmpServer: '',
  rtmpStreamKey: '',
  rtmpRead: '',
  stats: ''
};

/** What a relay's settings say: the pair it is used by. */
const RelaySettingsSchema = z.object({ protocol: z.enum(['srt', 'rtmp']) });
type RelaySettings = z.output<typeof RelaySettingsSchema>;

/** The pair a relay is used by, as its settings say: SRT's for one registered before it said. */
export function relayProtocolOf(gateway: ListedGateway): RelaySettings['protocol'] {
  const parsed = RelaySettingsSchema.safeParse(gateway.settings);
  return parsed.success ? parsed.data.protocol : 'srt';
}

/** One of a Cloudflare relay's connection tokens, as its form asks for it. */
interface CloudflareTokenField {
  name: Exclude<keyof CloudflareMoqGatewayInput, 'name'>;
  label: string;
  description: string;
}

/** A Cloudflare relay's two connection tokens, in the order its form asks for them. */
export const CLOUDFLARE_TOKEN_FIELDS = [
  {
    name: 'publish',
    label: 'Publish and subscribe token',
    description: 'Given to whatever publishes a stream to the relay.'
  },
  {
    name: 'subscribe',
    label: 'Subscribe-only token',
    description: 'Given to everyone who watches a stream there.'
  }
] as const satisfies readonly CloudflareTokenField[];

/** A Cloudflare relay's form, before anything is copied into it: its tokens are never read back. */
export const EMPTY_CLOUDFLARE_RELAY: CloudflareMoqGatewayInput = { name: '', publish: '', subscribe: '' };
