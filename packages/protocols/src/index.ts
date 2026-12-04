import { z } from 'zod';

// The delivery protocols: what each one is, wherever it is used. Its name, what it is called, how a connection by it is
// made (MoQ's own, or a URL), the URL schemes its servers have, encrypted and not, the protocol that is its TLS form,
// and how MediaMTX names it as a source to pull or a destination to push to where that differs from its URL.
//
// It does not say which protocols a gateway or a caller speaks: a gateway's provider says what it is published to and
// read by, and each caller says what it can send or play, in its own order of preference.

/** The URL schemes a protocol's servers have, without the colon: one with TLS (or its own encryption), and one without. */
interface Schemes {
  secure?: string;
  plain?: string;
}

/** How MediaMTX names a protocol's URLs, where that differs from the URL itself, by the scheme each takes. */
interface MediamtxNames {
  /** As a path's `source`, which it pulls. */
  source: string;
  /** As a path's `forward` destination, which it pushes to. */
  destination: string;
}

/** What is true of a protocol wherever it is used. */
interface ProtocolFacts {
  label: string;
  /** `moq`: a relay, a path and a broadcast. `url`: one URL, by one of `schemes`. */
  transport: 'moq' | 'url';
  schemes?: Schemes;
  /** The protocol that is this one over TLS, served beside it by a server with a certificate. */
  secured?: string;
  /**
   * How MediaMTX names the URLs: `<name>s:` for a URL by the secure scheme and `<name>:` for one by the plain, as it
   * pulls WebRTC by WHEP (`wheps://`) and pushes by WHIP (`whips://`). The URL as it is without.
   */
  mediamtx?: MediamtxNames;
}

export const PROTOCOLS = {
  moq: { label: 'MoQ', transport: 'moq' },
  webrtc: {
    label: 'WebRTC',
    transport: 'url',
    schemes: { secure: 'https', plain: 'http' },
    mediamtx: { source: 'whep', destination: 'whip' }
  },
  rtsp: { label: 'RTSP', transport: 'url', schemes: { plain: 'rtsp' }, secured: 'rtsps' },
  rtsps: { label: 'RTSPS', transport: 'url', schemes: { secure: 'rtsps' } },
  rtmp: { label: 'RTMP', transport: 'url', schemes: { plain: 'rtmp' }, secured: 'rtmps' },
  rtmps: { label: 'RTMPS', transport: 'url', schemes: { secure: 'rtmps' } },
  // Encrypted by its passphrase, not TLS: no certificate is needed to serve it.
  srt: { label: 'SRT', transport: 'url', schemes: { secure: 'srt' } },
  // SRT over several links at once, as bonded encoders send it: encrypted by SRT's passphrase too.
  srtla: { label: 'SRTLA', transport: 'url', schemes: { secure: 'srtla' } },
  // Encrypted only by a pre-shared key its URL may or may not carry, so taken as plain.
  rist: { label: 'RIST', transport: 'url', schemes: { plain: 'rist' } },
  hls: { label: 'HLS', transport: 'url', schemes: { secure: 'https', plain: 'http' } }
} as const satisfies Record<string, ProtocolFacts>;

/** A protocol's name, as `PROTOCOLS` keys it. */
type ProtocolName = keyof typeof PROTOCOLS;

// SAFETY: `PROTOCOLS` has at least one key, and `Object.keys` lists exactly its own.
const protocolIds = Object.keys(PROTOCOLS) as [ProtocolName, ...ProtocolName[]];

/** Every protocol, in the order the studio lists them. */
export const PROTOCOL_IDS = protocolIds;

export const ProtocolSchema = z.enum(PROTOCOL_IDS).describe('A delivery protocol, such as `moq`, `webrtc` or `srt`.');
export type Protocol = z.output<typeof ProtocolSchema>;

/** A protocol connected to by one URL: every one but MoQ. */
export type UrlProtocol = { [P in Protocol]: (typeof PROTOCOLS)[P]['transport'] extends 'url' ? P : never }[Protocol];

/** Whether `value` names a protocol. */
export function isProtocol(value: string): value is Protocol {
  return Object.hasOwn(PROTOCOLS, value);
}

/** A URL's scheme, lowercased with its colon, as `URL.protocol` gives it: none for what is not a URL. */
function schemeOf(url: string): string | undefined {
  const match = /^([a-z][a-z0-9+.-]*):/iu.exec(url);
  return match === null ? undefined : `${match[1]!.toLowerCase()}:`;
}

/** Whether a connection by the protocol is by one URL, rather than MoQ's relay, path and broadcast. */
export function isUrlProtocol(value: string): value is UrlProtocol {
  return isProtocol(value) && factsOf(value).transport === 'url';
}

function factsOf(protocol: Protocol): ProtocolFacts {
  return PROTOCOLS[protocol];
}

/** What a protocol is called, or the name itself for one the studio doesn't know. */
export function protocolLabelOf(protocol: string): string {
  return isProtocol(protocol) ? factsOf(protocol).label : protocol;
}

/** The URL schemes the protocol's servers have, as `URL.protocol` gives them (`https:`): none for MoQ. */
export function schemesOf(protocol: Protocol): string[] {
  const { schemes } = factsOf(protocol);
  if (schemes === undefined) return [];
  return [schemes.secure, schemes.plain].filter(scheme => scheme !== undefined).map(scheme => `${scheme}:`);
}

/**
 * Whether a connection by the protocol at `url` is encrypted: MoQ always is (QUIC); a URL is when its scheme is the
 * protocol's secure one.
 */
export function isEncrypted(protocol: Protocol, url: string): boolean {
  const { transport, schemes } = factsOf(protocol);
  if (transport === 'moq') return true;
  if (schemes?.secure === undefined) return false;
  return schemeOf(url) === `${schemes.secure}:`;
}

/** The protocol that is this one over TLS (RTSPS for RTSP), if it has one. */
export function securedOf(protocol: Protocol): Protocol | undefined {
  const { secured } = factsOf(protocol);
  return secured !== undefined && isProtocol(secured) ? secured : undefined;
}

/**
 * The protocols, as they are, without each that is another's TLS form (RTSPS, RTMPS): what is left to ask by of a
 * gateway that has no certificate, so serves none of those.
 */
export function withoutSecured<P extends string>(protocols: readonly P[]): P[] {
  const secured = new Set(PROTOCOL_IDS.map(securedOf).filter(protocol => protocol !== undefined));
  return protocols.filter(protocol => !isProtocol(protocol) || !secured.has(protocol));
}

// Who plays and sends what, in their order of preference. Said once, here, because each is asked with on one side
// (the agent and the browser, whenever they ask to connect) and planned from on the other (the studio API, which says
// ahead of time how each reader would read each stream). An agent in the field may be of an older build with another
// order: the plan then says what a current agent would do, and a live connection is still decided by what was asked.

/**
 * The protocols a MediaMTX the agent runs pulls into OBS, in its order of preference: the secure ones first, then
 * their plain forms, then SRT.
 */
export const AGENT_PULLS = ['rtsps', 'rtmps', 'rtsp', 'rtmp', 'srt'] as const satisfies readonly Protocol[];

/** Every protocol an output's agent plays into OBS, in its order of preference: MoQ, then what it pulls. */
export const AGENT_PLAYS = ['moq', ...AGENT_PULLS] as const satisfies readonly Protocol[];

/**
 * The protocols an agent publishes a delivery or a preview by, in its order of preference: MoQ, and the rest pushed by
 * its gateway. A gateway settles on the first it takes. SRT before RTMPS, because MediaMTX's RTMPS push failed against
 * Cloudflare Stream's ingest while its SRT push worked: move RTMPS up once a MediaMTX release pushes it reliably.
 */
export const AGENT_SENDS = ['moq', 'srt', 'rtmps', 'rtmp'] as const satisfies readonly Protocol[];

/**
 * What a member's browser plays: MoQ. The studio's player reads nothing else, so a stream delivered only by another
 * protocol shows its card there.
 */
export const BROWSER_PLAYS = ['moq'] as const satisfies readonly Protocol[];

/**
 * The URL by the protocol as MediaMTX takes it as a path's `source` to pull, or a `forward` destination to push to:
 * WebRTC's `https:` WHEP endpoint as `wheps:`, its WHIP endpoint as `whips:` (`whep:` and `whip:` without TLS). Any
 * other URL as it is.
 */
export function mediamtxUrlOf(protocol: Protocol, url: string, role: keyof MediamtxNames): string {
  const { mediamtx, schemes } = factsOf(protocol);
  const scheme = schemeOf(url);
  if (mediamtx === undefined || schemes === undefined || scheme === undefined) return url;
  const name = mediamtx[role];
  if (scheme === `${schemes.secure}:`) return `${name}s:${url.slice(scheme.length)}`;
  if (scheme === `${schemes.plain}:`) return `${name}:${url.slice(scheme.length)}`;
  return url;
}
