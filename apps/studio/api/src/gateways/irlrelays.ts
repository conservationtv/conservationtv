import { z } from 'zod';
import { ApiFailure } from '../errors.ts';
import { selectGatewayCredentials } from '../services/gateways.ts';
import { provider, type EncoderServer } from './provider.ts';

// An IRLrelays relay (https://irlrelays.com): a hosted relay a camera or bonded encoder publishes to (SRT, SRTLA, RTMP
// or RIST), and that OBS, here an output's agent, reads by SRT. One relay carries one stream, so the gateway is
// singular: it holds one delivery at a time, and is published to only when it is named.
//
// IRLrelays has no API: everything about a relay is copied from its dashboard, and is secret, so it is the gateway's
// credentials, never its settings: the address each protocol publishes to, the OBS playback URL readers read, and the
// private stats URL NOALBS reads. No credential is short-lived, so a connection carries none of its own and never
// expires: the URLs carry what admits them.
//
// What is live is what the relay's stats URL says. It answers as an SRT Live Server's stats page (NOALBS's
// `SrtLiveServer` stream server, whichever protocol the relay is published by): `publishers`, by publisher, while
// something publishes, and none while nothing does.

/** How long the relay has to answer its stats, before it is taken not to be able to say. */
const STATS_TIMEOUT_MS = 3_000;

const INGEST = ['srt', 'srtla', 'rtmp', 'rist'] as const;
const EGRESS = ['srt'] as const;

/** A URL with one of the schemes given. */
const urlWith = (...schemes: string[]) =>
  z.url().refine(value => schemes.includes(new URL(value).protocol), `Expected a ${schemes.join(' or ')} URL`);

/** What a relay is published to, by each protocol its dashboard gives: at least one. */
const PublishSchema = z
  .strictObject({
    srt: urlWith('srt:').optional(),
    srtla: urlWith('srtla:').optional(),
    rtmp: z.strictObject({ server: urlWith('rtmp:', 'rtmps:'), streamKey: z.string().min(1) }).optional(),
    rist: urlWith('rist:').optional()
  })
  .refine(publish => Object.values(publish).some(value => value !== undefined), 'Give at least one publish address');
type Publish = z.output<typeof PublishSchema>;

/** A relay's secrets, as its dashboard gives them. */
const IrlrelaysCredentialsSchema = z.strictObject({
  publish: PublishSchema,
  /** The OBS playback URL: where readers read the relay by SRT. */
  playback: urlWith('srt:'),
  /** The private stats URL NOALBS reads, which says whether anything publishes to the relay: none to not ask. */
  stats: urlWith('https:').optional()
});
type IrlrelaysCredentials = z.output<typeof IrlrelaysCredentialsSchema>;

/** Which organisation's gateway is asked of. */
interface GatewayAt {
  organisationId: string;
  gatewayId: string;
}

/** The relay's secrets, read by trusted code: `gateway_unavailable` for a gateway registered with none fit. */
async function credentialsOf(request: GatewayAt): Promise<IrlrelaysCredentials> {
  const stored = await selectGatewayCredentials(request.organisationId, request.gatewayId);
  const parsed = IrlrelaysCredentialsSchema.safeParse(stored);
  if (!parsed.success) throw new ApiFailure('gateway_unavailable', { cause: parsed.error });
  return parsed.data;
}

/** Where an encoder publishes to the relay by each protocol it is given an address for. */
function encoderServers(publish: Publish): EncoderServer[] {
  const servers: EncoderServer[] = [];
  if (publish.srtla !== undefined) servers.push({ protocol: 'srtla', url: publish.srtla });
  if (publish.srt !== undefined) servers.push({ protocol: 'srt', url: publish.srt });
  if (publish.rist !== undefined) servers.push({ protocol: 'rist', url: publish.rist });
  if (publish.rtmp !== undefined) {
    const { server, streamKey } = publish.rtmp;
    const root = server.endsWith('/') ? server.slice(0, -1) : server;
    servers.push({ protocol: 'rtmp', url: `${root}/${streamKey}`, server: root, streamKey });
  }
  return servers;
}

/** An SRT Live Server's stats page, as far as it is read: who publishes now. */
const StatsSchema = z.looseObject({ publishers: z.record(z.string(), z.json()).nullish() });
type Stats = z.output<typeof StatsSchema>;

/** Whether anything publishes to the relay, by its stats page. Throws if it cannot say. */
async function publishing(stats: string): Promise<boolean> {
  const response = await fetch(stats, { signal: AbortSignal.timeout(STATS_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`The relay answered HTTP ${response.status} for its stats`);
  const body: Stats = StatsSchema.parse(await response.json());
  return Object.keys(body.publishers ?? {}).length > 0;
}

export const irlrelays = provider.organisation({
  name: 'IRLrelays',
  ingest: INGEST,
  egress: EGRESS,
  // Nothing it reads is not secret: a relay is all credentials.
  settings: z.strictObject({}),
  credentials: IrlrelaysCredentialsSchema,
  singular: true,
  encoder: async request => {
    const { publish } = await credentialsOf(request);
    return encoderServers(publish);
  },
  live: async request => {
    const { stats } = await credentialsOf(request);
    if (stats === undefined) return Object.fromEntries(request.deliveryIds.map(id => [id, null]));
    const live = await publishing(stats);
    return Object.fromEntries(request.deliveryIds.map(id => [id, live]));
  },
  // The one place there is, whichever delivery asks: the relay holds only one.
  connect: async request => {
    const credentials = await credentialsOf(request);
    if (request.action === 'read') return { protocol: request.protocol, url: credentials.playback };
    const server = encoderServers(credentials.publish).find(candidate => candidate.protocol === request.protocol);
    if (server === undefined) throw new ApiFailure('unsupported_protocol');
    return { protocol: request.protocol, url: server.url };
  }
});
