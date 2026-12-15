import { relayMetrics } from '@conservationtv/reports';
import { z } from 'zod';
import { ApiFailure } from '../errors.ts';
import { selectGatewayCredentials } from '../services/gateways.ts';
import { provider, type EncoderServer } from './provider.ts';
import { reportedDeliveries } from './reported.ts';

// An IRLrelays relay (https://irlrelays.com): a hosted relay a camera or bonded encoder publishes to, and that OBS, here
// an output's agent, reads. One relay carries one stream, so the gateway is singular: it holds one exposure at a time,
// takes no previews, and is published to only when it is named.
//
// A relay does not carry a stream from one protocol to another: published by RTMP, it is read by RTMP, and its SRT
// server has nothing to play (checked against a relay published by RTMP: its SRT playback address accepted the
// handshake and closed at once, as it does for a stream that isn't there, while its RTMP address played). So its
// addresses come in pairs, each what is published by a protocol and where that is read: SRT's (published by SRT or
// SRTLA, read by SRT) and RTMP's (published and read by RTMP). It carries one stream, so it is used by one pair at a
// time, which its settings name (`protocol`): encoders are given that pair's addresses, an agent sending it a copy
// publishes by that pair, and readers read that pair alone. RIST is not taken: nothing here reads it back.
//
// IRLrelays has no API: everything about a relay is copied from its dashboard, and is secret, so it is the gateway's
// credentials, never its settings: each pair's addresses, and the private stats URL NOALBS reads. No credential is
// short-lived, so a connection carries none of its own and never expires: the URLs carry what admits them. Settings
// and credentials are checked apart, so a relay whose settings name a pair its credentials don't give is registered,
// and nothing reads it or publishes to it (`playable`, `connect`) until one or the other is changed.
//
// What is live is what the relay's stats URL says. It answers as an SRT Live Server's stats page (NOALBS's
// `SrtLiveServer` stream server, whichever protocol the relay is published by): `publishers`, by publisher, while
// something publishes, and none while nothing does. This API never asks it. A relay registered with one is a relay
// that publishes stats, as conservation.tv's are: an agent of the organisation's covers each delivery there
// (the plan's `observer`, src/plan/plan.ts), polls the page (`page`) and reports what it says, so its
// health is judged as any relay's (@conservationtv/health's exposure.ts), and it is live while that agent last said the relay has it
// (`relay.announced`). A relay registered with no stats URL has nothing set to report about it: its deliveries are
// unknown, here and to the status (src/health/status.ts).

const INGEST = ['srt', 'srtla', 'rtmp'] as const;
const EGRESS = ['srt', 'rtmp'] as const;
type Ingest = (typeof INGEST)[number];
type Egress = (typeof EGRESS)[number];

/** A URL with one of the schemes given. */
const urlWith = (...schemes: string[]) =>
  z.url().refine(value => schemes.includes(new URL(value).protocol), `Expected a ${schemes.join(' or ')} URL`);

/** SRT's pair: published by SRT, SRTLA or both (at least one), and read by SRT. */
const SrtPairSchema = z.strictObject({
  publish: z
    .strictObject({ srt: urlWith('srt:').optional(), srtla: urlWith('srtla:').optional() })
    .refine(publish => publish.srt !== undefined || publish.srtla !== undefined, 'Give SRT, SRTLA or both'),
  /** The OBS playback URL by SRT. */
  read: urlWith('srt:')
});
type SrtPair = z.output<typeof SrtPairSchema>;

/** RTMP's pair: published by RTMP, as a server and stream key apart, as OBS takes them, and read by plain RTMP. */
const RtmpPairSchema = z.strictObject({
  publish: z.strictObject({ server: urlWith('rtmp:', 'rtmps:'), streamKey: z.string().min(1) }),
  /** The OBS playback URL by RTMP. */
  read: urlWith('rtmp:')
});
type RtmpPair = z.output<typeof RtmpPairSchema>;

/** A relay's secrets, as its dashboard gives them: each pair it is used by (at least one), and its stats URL. */
const IrlrelaysCredentialsSchema = z
  .strictObject({
    srt: SrtPairSchema.optional(),
    rtmp: RtmpPairSchema.optional(),
    /** The private stats URL NOALBS reads, which says whether anything publishes to the relay: none to have none read. */
    stats: urlWith('https:').optional()
  })
  .refine(credentials => credentials.srt !== undefined || credentials.rtmp !== undefined, 'Give SRT, RTMP or both');
type IrlrelaysCredentials = z.output<typeof IrlrelaysCredentialsSchema>;

/** Which of its pairs the relay is used by now: SRT's or RTMP's. Not secret, so a setting. */
const IrlrelaysSettingsSchema = z.strictObject({ protocol: z.enum(['srt', 'rtmp']) });
type IrlrelaysSettings = z.output<typeof IrlrelaysSettingsSchema>;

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

/** Where a pair is published to by one protocol. */
interface PairServer extends EncoderServer {
  protocol: Ingest;
}

/** Where a pair is read, and by which protocol. */
interface PairRead {
  protocol: Egress;
  url: string;
}

/** A pair, by what is published there and where that is read. */
interface Pair {
  /** Where an encoder or an agent publishes, by each protocol the pair is published by. */
  publish: PairServer[];
  read: PairRead;
}

/** SRT's pair: SRTLA's address first, as a bonded encoder is what a relay is mostly published by. */
function srtPair({ publish, read }: SrtPair): Pair {
  const servers: PairServer[] = [];
  if (publish.srtla !== undefined) servers.push({ protocol: 'srtla', url: publish.srtla, fields: [] });
  if (publish.srt !== undefined) servers.push({ protocol: 'srt', url: publish.srt, fields: [] });
  return { publish: servers, read: { protocol: 'srt', url: read } };
}

/** RTMP's pair. Every address admits whatever holds it, so each is secret: its server and stream key apart, as OBS takes them. */
function rtmpPair({ publish, read }: RtmpPair): Pair {
  const root = publish.server.endsWith('/') ? publish.server.slice(0, -1) : publish.server;
  const fields = [
    { name: 'server', label: 'Server', value: root, secret: false },
    { name: 'streamKey', label: 'Stream key', value: publish.streamKey, secret: true }
  ];
  return {
    publish: [{ protocol: 'rtmp', url: `${root}/${publish.streamKey}`, fields }],
    read: { protocol: 'rtmp', url: read }
  };
}

/** The pair the relay is used by now, as its settings name it: undefined when its credentials don't give that pair. */
function pairOf(credentials: IrlrelaysCredentials, settings: IrlrelaysSettings): Pair | undefined {
  if (settings.protocol === 'srt') return credentials.srt && srtPair(credentials.srt);
  return credentials.rtmp && rtmpPair(credentials.rtmp);
}

/** Which organisation's relay is asked of, with the settings that name the pair it is used by. */
interface RelayAt extends GatewayAt {
  settings: IrlrelaysSettings;
}

/** The pair the relay is used by now: `unsupported_protocol` when its credentials don't give the one its settings name. */
async function pairAt(request: RelayAt): Promise<Pair> {
  const pair = pairOf(await credentialsOf(request), request.settings);
  if (pair === undefined) throw new ApiFailure('unsupported_protocol');
  return pair;
}

export const irlrelays = provider.organisation({
  name: 'IRLrelays',
  ingest: INGEST,
  egress: EGRESS,
  // Which pair it is used by, the one thing about a relay that is not secret: the protocol it is read by.
  settings: IrlrelaysSettingsSchema,
  offers: settings => [settings.protocol],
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
  // A relay is where it is read: SRT's playback address, else RTMP's, whichever pair it is used by now.
  identity: credentials => {
    const parsed = IrlrelaysCredentialsSchema.safeParse(credentials);
    if (!parsed.success) return null;
    return parsed.data.srt?.read ?? parsed.data.rtmp?.read ?? null;
  },
  // Only the pair it is used by: published by another, it would be read by nothing.
  encoder: async request => {
    const pair = pairOf(await credentialsOf(request), request.settings);
    return pair?.publish ?? [];
  },
  page: credentials => {
    const parsed = IrlrelaysCredentialsSchema.safeParse(credentials);
    if (!parsed.success || parsed.data.stats === undefined) return null;
    return { format: 'srt-live-server', url: parsed.data.stats };
  },
  live: request => reportedDeliveries(request.organisationId, request.deliveryIds, relayMetrics.announced),
  // Read by the pair it is used by alone (`offers`), and by none while its credentials don't give that pair.
  playable: async request => {
    const pair = pairOf(await credentialsOf(request), request.settings);
    const protocols = pair === undefined ? [] : [pair.read.protocol];
    return Object.fromEntries(request.deliveryIds.map(deliveryId => [deliveryId, protocols]));
  },
  // The one place there is, whichever delivery asks: the relay holds only one, by the pair it is used by.
  connect: async request => {
    const pair = await pairAt(request);
    if (request.action === 'read') {
      if (request.protocol !== pair.read.protocol) throw new ApiFailure('unsupported_protocol');
      return pair.read;
    }
    // Published by the protocol asked when the pair takes it, else by the pair's own: an agent sending a copy asks SRT
    // first, which a relay used by RTMP would never read back. Its answer says which.
    const asked = pair.publish.find(server => server.protocol === request.protocol);
    const server = asked ?? pair.publish.find(candidate => candidate.protocol !== 'srtla');
    if (server === undefined) throw new ApiFailure('unsupported_protocol');
    return { protocol: server.protocol, url: server.url };
  }
});
