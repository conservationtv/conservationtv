import type { Page } from 'playwright';
import { withCameras, type CameraOptions } from './cameras.ts';
import { openStudio } from './studio.ts';
import { HILLTOP_PI, Site, type Listed } from './studio-infrastructure.ts';
import { MADE, madeId, World } from './studio-world.ts';

// Streams to film the studio with, which take what is written to them: their deliveries, recorders and keys, and what
// the plan says of each delivery, as the API's own planner words it for the few arrangements the films make.

export const BADGER = '019e7b82-b66b-7553-a10d-54cbfedaf674';
/** One that is published to, rather than a camera's. */
export const PUSHED = madeId(40);
export const ONLINE = 'conservationtv';
export const HILLTOP_GATEWAY = '019e5295-3e7d-7a37-b0b7-05a3ba21cabf';

/** What admits a reader, in a film. */
const TOKEN = 'made-up.token-for-this-film.signature';
/** Where MediaMTX serves each protocol. */
const READ = {
  webrtc: 'https://HOST:8889/PATH/whep',
  rtsp: 'rtsp://HOST:8554/PATH',
  rtsps: 'rtsps://HOST:8322/PATH',
  rtmp: 'rtmp://HOST:1935/PATH',
  rtmps: 'rtmps://HOST:1936/PATH',
  hls: 'https://HOST:8888/PATH/index.m3u8'
};

const whereRead = (protocol: string) => Object.entries(READ).find(([name]) => name === protocol)![1];

/** Where a delivery goes, what it takes the stream from, and who is pinned to send it. */
interface Ask {
  id: string;
  gatewayId: string;
  upstreamExposureId: string | null;
  publisherDeviceId: string | null;
}

/** How the plan moves one delivery of a stream: what it starts from, who carries it and who reports on it. */
function legOf(site: Site, gateways: Listed[], stream: Listed, ask: Ask): Listed {
  const gateway = gateways.find(({ id }) => id === ask.gatewayId);
  const feed = stream.exposures.find(({ id }: Listed) => id === ask.upstreamExposureId);
  const pinned = site.list('devices').find(({ id }) => id === ask.publisherDeviceId);
  const origin = stream.sourceDeviceId
    ? { kind: 'camera', id: stream.sourceDeviceId }
    : { kind: 'publisher', id: null };
  const from = feed ? { kind: 'delivery', id: feed.id } : origin;
  const agent = gateway.hostAgentId ?? HILLTOP_PI;
  const external = from.kind === 'publisher' && !pinned;
  const unpinned = external ? { kind: 'external', id: null } : { kind: 'agent', id: agent };
  const carrier = pinned ? { kind: pinned.kind, id: pinned.id } : unpinned;
  const observer = { means: gateway.observed, agentId: agent };
  const decided = (rule: string, outcome: Listed) => ({ rule, outcome });
  const held = carrier.kind === 'agent' && gateway.hostAgentId === carrier.id;
  return {
    id: ask.id,
    signal: { kind: 'stream', id: stream.id },
    from,
    gatewayId: gateway.id,
    carrier,
    hostAgentId: gateway.hostAgentId,
    held,
    accepts: gateway.accepts,
    runs: true,
    reasons: [],
    observer,
    decisions: [
      decided(`carrier.${feed ? 'copy' : 'origin'}`, carrier),
      decided('carrier', carrier),
      decided('held', held),
      decided('observer', observer)
    ]
  };
}

/** Why the plan has a delivery not run, as the API names it, and what about. */
interface Refusal {
  code: string;
  about: string;
}

/** The organisation's streams, with a plan that follows them. */
export class Streams {
  readonly site: Site;
  readonly world: World;
  private readonly plan: Listed;
  private made = 50;
  key: string | null = null;
  /** The only rules a delivery is said to be decided by, for a film to have few to read. */
  rules: string[] | undefined;

  private constructor(site: Site, plan: Listed) {
    this.site = site;
    this.world = site.world;
    this.plan = plan;
  }

  /** Readies a page for them, with their pictures in the players; before the page is opened. */
  static async over(page: Page, options?: CameraOptions): Promise<Streams> {
    await withCameras(page, options);
    const site = await Site.over(page);
    const streams = new Streams(site, await World.read('/plan'));
    streams.serve();
    return streams;
  }

  find(id: string): Listed {
    return this.site.find('streams', id);
  }

  /** A stream published to from outside at the hilltop's gateway, and sent on from there to conservation.tv. */
  addPushed(change: Listed = {}): Listed {
    const exposure = { params: {}, sizes: [], createdAt: MADE, publisherDeviceId: null };
    const stream = {
      code: 'HIDE',
      name: 'Hide feeder',
      id: PUSHED,
      createdAt: '2026-05-31T09:12:00.000Z',
      sourceDeviceId: null,
      exposures: [
        { ...exposure, id: madeId(41), gatewayId: HILLTOP_GATEWAY, upstreamExposureId: null },
        { ...exposure, id: madeId(42), gatewayId: ONLINE, upstreamExposureId: madeId(41) }
      ],
      recorders: [],
      ...change
    };
    this.site.add('streams', stream);
    for (const { id } of stream.exposures) this.site.judge(`exposure:${id}`, 'healthy');
    this.connect(stream);
    return stream;
  }

  /** Why a reader cannot read any stream, by the output's ID, for those that cannot. */
  unread: Record<string, string> = {};

  /** Has the plan say why a delivery cannot run: `asked` for those with a refusal, by what is asked. */
  refuses: ((ask: Ask) => Refusal | undefined) | undefined;

  private leg(stream: Listed, ask: Ask): Listed {
    const leg = legOf(this.site, this.plan.gateways, stream, ask);
    if (this.rules) leg.decisions = leg.decisions.filter(({ rule }: Listed) => this.rules?.includes(rule));
    const refused = this.refuses?.(ask);
    return refused ? { ...leg, runs: false, reasons: [{ ...refused, permanent: true }] } : leg;
  }

  /** What the plan says now: the streams' deliveries, and how a member's browser and each output reads them. */
  private planned(): Listed {
    const streams = this.site.list('streams');
    const legs = streams.flatMap(stream => stream.exposures.map((exposure: Ask) => this.leg(stream, exposure)));
    const others = this.plan.legs.filter(({ signal }: Listed) => signal.kind !== 'stream');
    const readers = new Map<string, Listed>(this.plan.routes.map(({ reader }: Listed) => [reader.id, reader]));
    const routes = streams.flatMap(stream => {
      const online = stream.exposures.find(({ gatewayId }: Ask) => gatewayId === ONLINE);
      const read = online
        ? { deliveryId: online.id, protocol: 'moq', reason: null }
        : { deliveryId: null, protocol: null, reason: stream.exposures.length > 0 ? 'unreachable' : 'undelivered' };
      return [...readers.values()].map(reader => {
        const reason = this.unread[reader.id];
        return { streamId: stream.id, reader, ...(reason ? { deliveryId: null, protocol: null, reason } : read) };
      });
    });
    return { ...this.plan, legs: [...legs, ...others], routes };
  }

  private serve() {
    const { world, site } = this;
    world.serve('/plan', () => this.planned());
    world.serve('POST /plan/proposals/deliveries', ({ streamId, exposureId, ...ask }) => {
      const leg = this.leg(this.find(streamId), { ...ask, id: exposureId ?? madeId(49) });
      const [reason] = leg.reasons;
      return { leg, refusal: reason ? { code: reason.code, about: reason.about } : null };
    });
    world.on('POST', /^\/streams$/u, ({ name, code = null, sourceDeviceId = null, gatewayIds = [] }) => {
      const stream = this.addPushed({ name, code, id: madeId(39), createdAt: MADE, sourceDeviceId });
      stream.exposures = stream.exposures.filter(({ gatewayId }: Ask) => gatewayIds.includes(gatewayId));
      return stream;
    });
    world.on('PATCH', /^\/streams\/([^/]+)$/u, (body, [id]) => Object.assign(this.find(id), body));
    world.on('DELETE', /^\/streams\/([^/]+)$/u, (_, [id]) =>
      site.only('streams', ...site.list('streams').flatMap(stream => (stream.id === id ? [] : [stream.id])))
    );
    world.on('POST', /^\/streams\/([^/]+)\/key$/u, () => {
      this.key = this.key === null ? 'made-up-4f2a-9c61' : 'made-up-81de-07b3';
      return { key: this.key, createdAt: MADE };
    });
    for (const stream of site.list('streams')) this.connect(stream);
    this.keep('exposures', { params: {}, sizes: [] });
    this.keep('recorders', {});
  }

  /** Where a delivery is published to and read from: made-up addresses and tokens, that say they are. */
  private connect(stream: Listed) {
    const { world, site } = this;
    const expiresAt = '2026-06-01T11:30:00.000Z';
    for (const { id: exposureId, gatewayId } of stream.exposures) {
      const at = `/streams/${stream.id}/exposures/${exposureId}`;
      const { hostname = 'relay.example' } = site.find('gateways', gatewayId).tls ?? {};
      world.serve(`POST ${at}/connections`, ({ protocol }) => {
        if (protocol === 'moq')
          return {
            protocol,
            relay: 'https://relay.example',
            path: '/film',
            broadcast: 'badger',
            token: TOKEN,
            expiresAt
          };
        return {
          protocol,
          url: whereRead(protocol).replace('HOST', hostname).replace('PATH', exposureId),
          token: TOKEN,
          expiresAt
        };
      });
      world.serve(`${at}/publishing`, () => ({
        exposureId,
        gatewayId,
        encoders: true,
        admission: 'streamKey',
        key: this.key,
        keyCreatedAt: this.key && MADE,
        servers:
          this.key === null
            ? []
            : [
                {
                  protocol: 'rtmps',
                  url: `rtmps://${hostname}/hide`,
                  fields: [
                    { name: 'server', label: 'Server', value: `rtmps://${hostname}/hide`, secret: false },
                    { name: 'key', label: 'Stream key', value: `live?key=${this.key}`, secret: true }
                  ]
                }
              ]
      }));
    }
  }

  /** Takes what is added to one of a stream's lists, changed in it and removed from it. */
  private keep(list: 'exposures' | 'recorders', like: Listed) {
    const one = new RegExp(`^/streams/([^/]+)/${list}/([^/]+)$`, 'u');
    this.world.on('POST', new RegExp(`^/streams/([^/]+)/${list}$`, 'u'), (body, [id]) => {
      const made = { ...like, ...body, id: madeId(this.made++), createdAt: MADE };
      this.find(id)[list].push(made);
      if (list === 'exposures') this.site.judge(`exposure:${made.id}`, 'healthy');
      return made;
    });
    this.world.on('PATCH', one, (body, [id, part]) =>
      Object.assign(
        this.find(id)[list].find((own: Listed) => own.id === part),
        body
      )
    );
    this.world.on('DELETE', one, (_, [id, part]) => {
      const stream = this.find(id);
      stream[list] = stream[list].filter((own: Listed) => own.id !== part);
    });
  }
}

/** Opens a stream's page: `?tab=` and what else its address says, and what is on it once it has come. */
export const openStream = (page: Page, id: string, ready: string, query = '') =>
  openStudio(page, `/streams/${id}${query}`, ready);
