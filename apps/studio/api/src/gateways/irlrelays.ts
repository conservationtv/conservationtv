import { relayMetrics } from '@conservationtv/reports';
import { z } from 'zod';
import { ApiFailure } from '../errors.ts';
import { selectGatewayCredentials } from '../services/gateways.ts';
import { provider, type EncoderServer } from './provider.ts';
import { reportedDeliveries } from './reported.ts';

// An IRLrelays relay (https://irlrelays.com): a hosted relay a camera or bonded encoder publishes to (SRT, SRTLA, RTMP
// or RIST), and that OBS, here an output's agent, reads. One relay carries one stream, so the gateway is singular: it
// holds one exposure at a time, takes no previews, and is published to only when it is named.
//
// A relay does not carry a stream from one protocol to another: published by RTMP, it is read by RTMP, and its SRT
// server has nothing to play (checked against a relay published by RTMP: its SRT playback address accepted the
// handshake and closed at once, as it does for a stream that isn't there, while its RTMP address played). So a relay
// is read by whichever protocol its playback URL is, and by no other (`playable`): SRT for one published by SRT or
// SRTLA, RTMP for one published by RTMP. RIST is not read: nothing here plays it.
//
// IRLrelays has no API: everything about a relay is copied from its dashboard, and is secret, so it is the gateway's
// credentials, never its settings: the address each protocol publishes to, the OBS playback URL readers read, and the
// private stats URL NOALBS reads. No credential is short-lived, so a connection carries none of its own and never
// expires: the URLs carry what admits them.
//
// What is live is what the relay's stats URL says. It answers as an SRT Live Server's stats page (NOALBS's
// `SrtLiveServer` stream server, whichever protocol the relay is published by): `publishers`, by publisher, while
// something publishes, and none while nothing does. This API never asks it. A relay registered with one is a relay
// that publishes stats, as conservation.tv's are: an agent of the organisation's covers each delivery there
// (the plan's `observer`, src/plan/plan.ts), polls the page (`page`) and reports what it says, so its
// health is judged as any relay's (src/health/exposure.ts), and it is live while that agent last said the relay has it
// (`relay.announced`). A relay registered with no stats URL has nothing set to report about it: its deliveries are
// unknown, here and to the status (src/health/status.ts).

const INGEST = ['srt', 'srtla', 'rtmp', 'rist'] as const;
const EGRESS = ['srt', 'rtmp', 'rtmps'] as const;
type Egress = (typeof EGRESS)[number];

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
  /** The OBS playback URL: where readers read the relay, by the protocol it is published by (SRT, or RTMP). */
  playback: urlWith('srt:', 'rtmp:', 'rtmps:'),
  /** The private stats URL NOALBS reads, which says whether anything publishes to the relay: none to have none read. */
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

/** The protocol the relay is read by: its playback URL's. */
function playbackProtocol(credentials: IrlrelaysCredentials): Egress {
  const { protocol } = new URL(credentials.playback);
  if (protocol === 'rtmp:') return 'rtmp';
  if (protocol === 'rtmps:') return 'rtmps';
  return 'srt';
}

/**
 * Where an encoder publishes to the relay by each protocol it is given an address for. Every address admits whatever
 * holds it, so each is secret: a URL alone, shown hidden, and RTMP's server and stream key apart, as OBS takes them.
 */
function encoderServers(publish: Publish): EncoderServer[] {
  const servers: EncoderServer[] = [];
  if (publish.srtla !== undefined) servers.push({ protocol: 'srtla', url: publish.srtla, fields: [] });
  if (publish.srt !== undefined) servers.push({ protocol: 'srt', url: publish.srt, fields: [] });
  if (publish.rist !== undefined) servers.push({ protocol: 'rist', url: publish.rist, fields: [] });
  if (publish.rtmp !== undefined) {
    const { server, streamKey } = publish.rtmp;
    const root = server.endsWith('/') ? server.slice(0, -1) : server;
    const fields = [
      { name: 'server', label: 'Server', value: root, secret: false },
      { name: 'streamKey', label: 'Stream key', value: streamKey, secret: true }
    ];
    servers.push({ protocol: 'rtmp', url: `${root}/${streamKey}`, fields });
  }
  return servers;
}

export const irlrelays = provider.organisation({
  name: 'IRLrelays',
  ingest: INGEST,
  egress: EGRESS,
  // Nothing it reads is not secret: a relay is all credentials.
  settings: z.strictObject({}),
  credentials: IrlrelaysCredentialsSchema,
  singular: true,
  hosted: true,
  // No agent of the organisation's runs it, so none republishes it onward, and its health is what the
  // agent covering its stats page reports, the same as a relay's: a relay registered with none is unknown.
  agent: false,
  health: 'agent',
  // Encoders are admitted by the relay's own addresses, which ignore the stream's key. They are the organisation's,
  // copied from the relay's dashboard, and IRLrelays has no API to replace them by: a changed key changes nothing
  // here, and the addresses change only when they are registered again (`organisations.gateways.update`).
  admission: 'own',
  credentialsChanged: async () => {},
  // A relay is its playback address: whatever publishes to it, that is where it is read.
  identity: credentials => {
    const parsed = IrlrelaysCredentialsSchema.safeParse(credentials);
    return parsed.success ? parsed.data.playback : null;
  },
  encoder: async request => {
    const { publish } = await credentialsOf(request);
    return encoderServers(publish);
  },
  page: credentials => {
    const parsed = IrlrelaysCredentialsSchema.safeParse(credentials);
    if (!parsed.success || parsed.data.stats === undefined) return null;
    return { format: 'srt-live-server', url: parsed.data.stats };
  },
  live: request => reportedDeliveries(request.organisationId, request.deliveryIds, relayMetrics.announced),
  // Read by its playback URL's protocol alone, whichever delivery asks: a reader that plays only another has none.
  playable: async request => {
    const credentials = await credentialsOf(request);
    const protocol = playbackProtocol(credentials);
    return Object.fromEntries(request.deliveryIds.map(deliveryId => [deliveryId, [protocol]]));
  },
  // The one place there is, whichever delivery asks: the relay holds only one.
  connect: async request => {
    const credentials = await credentialsOf(request);
    if (request.action === 'read') {
      const protocol = playbackProtocol(credentials);
      if (request.protocol !== protocol) throw new ApiFailure('unsupported_protocol');
      return { protocol, url: credentials.playback };
    }
    // A relay read by RTMP plays only what is published by RTMP, so whatever protocol was settled on, it is published
    // to by RTMP: an agent pushing a copy there asks SRT first, which nothing would read. Its answer says so.
    const read = playbackProtocol(credentials);
    const protocol = read === 'srt' || request.protocol === 'rtmp' ? request.protocol : 'rtmp';
    const server = encoderServers(credentials.publish).find(candidate => candidate.protocol === protocol);
    if (server === undefined) throw new ApiFailure('unsupported_protocol');
    return { protocol, url: server.url };
  }
});
