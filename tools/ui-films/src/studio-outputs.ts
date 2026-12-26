import type { Page } from 'playwright';
import { ORGANISATION, SHOW } from './studio.ts';
import { MADE, madeId, World } from './studio-world.ts';

// The made-up organisation's outputs, with a memory of what the films do to them and to the channels they go to. The
// scenarios don't list outputs by the version the app asks for, and refuse every write.

/* oxlint-disable typescript/no-explicit-any -- the API's own shapes, which the app holds them to as it reads them. */
type Json = any;

export const OUTPUT = '019b6283-304f-79d8-8e57-ee27ba4131d0';
export const HILLTOP = '019ccc6f-daad-7601-953f-32b356f4e85a';
export const RIVERSIDE = '019e47f0-2206-7e88-aab6-ca080c1e2e22';
/** An agent no output runs on. */
export const SPARE = madeId(20);
export const RIVERSIDE_GATEWAY = '019e020c-313c-7846-a812-ef6b1d68dbc0';
export const TWITCH = '019a6e36-b3ee-762f-a18d-26fe4f5d8d9a';
export const RTMP = '0199bb9b-3ed9-7973-a736-e9541584dd7f';
/** Where the browser would ask an agent about itself, over a connection of its own. */
export const AGENT_SYSTEM = [
  'agent-direct',
  ORGANISATION,
  'a65193aabd9355447d57336f6f07e9637ad2d92d0ef0edcdbde24818a9581f08',
  'system'
];

export interface Outputs {
  world: World;
  /** The output most films are of. */
  output: Json;
  outputs: Json[];
  channels: Json[];
  /** How each subject that isn't healthy is, by its ID. */
  health: Map<string, string>;
  /** What each Twitch channel says of itself: its viewers, or null while it is offline. */
  viewers: Map<string, number | null>;
}

const all = new WeakMap<Page, Outputs>();
export const outputsOf = (page: Page) => all.get(page)!;

/** What a subject's status is served as, where the made-up world has none of it. */
const subject = (subjectId: string) => ({
  subjectId,
  kind: 'Part',
  name: 'Part',
  fedBy: [],
  health: 'healthy',
  activity: 'active',
  freshness: 'fresh',
  status: 'healthy',
  own: 'healthy',
  reasons: [],
  causedBy: []
});

const latest = (subjectId: string, name: string, value: number) => ({
  subjectId,
  name,
  reporterId: RIVERSIDE,
  unit: null,
  dimensions: {},
  points: [{ at: MADE, avg: value, min: value, max: value, last: value, count: 1 }]
});

const TRAFFIC = new Map([
  ['program', 'program.ingest.bitrate'],
  ['forward', 'forward.egress.bitrate'],
  ['preview', 'preview.egress.bitrate']
]);

/** A line that wanders about what an output or a part of one sends: the same at a time whenever it is asked for. */
function wave(steady: number, from: number, to: number, step: number) {
  const points = [];
  for (let at = Math.ceil(from / step) * step; at < to; at += step) {
    // One wave slow and one quick.
    const n = at / step;
    const avg = steady + Math.sin(n / 9) * 260_000 + Math.sin(n * 1.7) * 90_000 + Math.sin(n * 0.61 + 2) * 120_000;
    points.push({ at: new Date(at).toISOString(), avg, min: avg, max: avg, last: avg, count: 1 });
  }
  return points;
}

/** What the outputs' agent reported of their traffic. */
const traffic = (subjectIds: string[], names: string[], from: number, to: number, step: number) =>
  subjectIds.flatMap(subjectId => {
    const [kind] = subjectId.split(':');
    const name = TRAFFIC.get(kind);
    if (!name || !names.includes(name)) return [];
    const points = wave(kind === 'program' ? 6_050_000 : 5_950_000, from, to, step);
    return [{ subjectId, name, reporterId: RIVERSIDE, unit: 'bps', dimensions: {}, points }];
  });

/** Serves the outputs and channels, and takes every write to them. Before the studio is opened. */
export async function serveOutputs(page: Page): Promise<Outputs> {
  const world = await World.over(page);
  const [{ outputs }, { channels }, { agents }, status] = await Promise.all([
    World.read('/outputs', 2),
    World.read('/channels'),
    World.read('/agents'),
    World.read('/status')
  ]);
  for (const output of outputs) if (output.device) output.device.standbyDeviceId = null;
  // Each on an agent of its own, as they have to be.
  outputs[1].device.deviceId = HILLTOP;
  const [agent] = agents;
  const spare = { ...agent, id: SPARE, priority: 1, device: { ...agent.device, name: 'gatehouse-mini' } };
  const own: Outputs = {
    world,
    outputs,
    channels,
    output: outputs.find((output: Json) => output.id === OUTPUT),
    health: new Map(),
    viewers: new Map([[TWITCH, 128]])
  };
  all.set(page, own);
  const find = (id: string) => own.outputs.find(output => output.id === id);
  const without = (parts: Json[], id: string) => parts.filter(part => part.id !== id && part.channelId !== id);
  let made = 10;

  world.serve('/agents', () => ({ agents: [...agents, spare] }));
  world.serve('/outputs', () => ({ outputs: own.outputs }));
  world.serve('/channels', () => ({ channels: own.channels, twitch: true }));
  world.serve('/status', () => {
    const parts = own.outputs.flatMap(output => [
      `program:${output.id}`,
      ...output.forwards.map((part: Json) => `forward:${part.id}`),
      ...output.previews.map((part: Json) => `preview:${part.id}`),
      ...output.recorders.map((part: Json) => `recorder:${part.id}`)
    ]);
    // Those a film adds are there already, so each comes with its status.
    const known = new Set(status.subjects.map((each: Json) => each.subjectId));
    const more = [
      ...parts,
      ...[11, 12, 13].flatMap(n => [`forward:${madeId(n)}`, `preview:${madeId(n)}`, `recorder:${madeId(n)}`])
    ];
    const subjects = [...status.subjects, ...more.filter(id => !known.has(id)).map(subject)];
    return {
      ...status,
      subjects: subjects.map(each => {
        const health = own.health.get(each.subjectId);
        return health ? { ...each, status: health, own: health } : each;
      })
    };
  });
  const sent = (subject: string) =>
    !own.outputs.some(output =>
      output.forwards.some((part: Json) => !part.enabled && subject === `forward:${part.id}`)
    );
  world.serve('POST /subjects/metrics/query', ({ subjectIds, names, from, to, step }) => ({
    step,
    series: [
      // Nothing is sent to a channel that is off.
      ...traffic(subjectIds.filter(sent), names, Date.parse(from), Date.parse(to), step * 1000),
      ...[...own.viewers].flatMap(([id, viewers]) => [
        latest(`channel:${id}`, 'channel.live', viewers === null ? 0 : 1),
        ...(viewers === null ? [] : [latest(`channel:${id}`, 'channel.viewers', viewers)])
      ])
    ].filter(series => subjectIds.includes(series.subjectId) && names.includes(series.name))
  }));

  // Where a preview is read: at a relay anywhere, or at a gateway on its network. The tokens are made up.
  world.on('POST', /^\/outputs\/([^/]+)\/previews\/([^/]+)\/connections$/u, (_, [id, preview]) => {
    const { gatewayId } = find(id).previews.find((each: Json) => each.id === preview);
    const token = 'example';
    const expiresAt = '2026-06-01T11:30:00.000Z';
    return gatewayId === 'conservationtv'
      ? { protocol: 'moq', relay: 'https://relay.example', path: '/previews', broadcast: preview, token, expiresAt }
      : {
          protocol: 'hls',
          url: `https://4f8936bf.gateways.conservation.tv:8888/${preview}/index.m3u8`,
          token,
          expiresAt
        };
  });
  world.on('POST', /^\/outputs$/u, body => {
    const output = {
      ...own.outputs[0],
      control: 'show',
      showId: null,
      ...body,
      id: madeId((made += 1)),
      createdAt: MADE,
      fps: 30,
      device: null,
      recorders: [],
      forwards: [],
      previews: []
    };
    own.outputs = [...own.outputs, output];
    return output;
  });
  world.on('PATCH', /^\/outputs\/([^/]+)$/u, (body, [id]) => Object.assign(find(id), body));
  world.on('DELETE', /^\/outputs\/([^/]+)$/u, (_, [id]) => {
    own.outputs = without(own.outputs, id);
  });
  world.on('PUT', /^\/outputs\/([^/]+)\/device$/u, (body, [id]) => {
    find(id).device = { createdAt: MADE, standbyDeviceId: null, ...body };
    return find(id).device;
  });
  world.on('DELETE', /^\/outputs\/([^/]+)\/device$/u, (_, [id]) => {
    find(id).device = null;
  });
  world.on('PUT', /^\/outputs\/([^/]+)\/standby$/u, (body, [id]) => {
    find(id).device.standbyDeviceId = body.deviceId;
    return find(id).device;
  });
  for (const kind of ['forwards', 'previews', 'recorders']) {
    world.on('POST', new RegExp(`^/outputs/([^/]+)/${kind}$`, 'u'), (body, [id]) => {
      const part = { params: {}, ...body, id: madeId((made += 1)), createdAt: MADE };
      find(id)[kind] = [...find(id)[kind], part];
      return part;
    });
    world.on('PATCH', new RegExp(`^/outputs/([^/]+)/${kind}/([^/]+)$`, 'u'), (body, [id, part]) =>
      Object.assign(
        find(id)[kind].find((each: Json) => each.id === part),
        body
      )
    );
    world.on('DELETE', new RegExp(`^/outputs/([^/]+)/${kind}/([^/]+)$`, 'u'), (_, [id, part]) => {
      find(id)[kind] = without(find(id)[kind], part);
    });
  }
  world.on('POST', /^\/outputs\/([^/]+)\/control-channels$/u, (body, [id]) => {
    const control = { ...body, createdAt: MADE };
    find(id).controlChannels = [...find(id).controlChannels, control];
    return control;
  });
  world.on('DELETE', /^\/outputs\/([^/]+)\/control-channels\/([^/]+)$/u, (_, [id, channel]) => {
    find(id).controlChannels = without(find(id).controlChannels, channel);
  });
  world.on('POST', /^\/channels$/u, ({ name, kind = 'rtmp' }) => {
    const channel = { id: madeId((made += 1)), kind, name, externalId: null, externalLogin: null, createdAt: MADE };
    own.channels = [...own.channels, channel];
    return channel;
  });
  world.on('DELETE', /^\/channels\/([^/]+)$/u, (_, [id]) => {
    own.channels = without(own.channels, id);
    for (const output of own.outputs) output.forwards = without(output.forwards, id);
  });
  // An agent is asked over a connection the browser first asks for: it is never let have one, and told instead.
  await page.route(/\/organisations\/[^/]+\/browser$/u, () => new Promise(() => undefined));
  return own;
}

/** What an agent says of the OBS it runs: what of it the output's page reads. */
export const agentSays = (obs: Json = {}, phase = 'settled') => ({
  askedAt: Date.parse(MADE),
  system: {
    obs: {
      runtime: {
        state: 'running',
        installing: false,
        version: '32.0.2',
        output: OUTPUT,
        control: 'show',
        collection: 'ctv-ba4131d0',
        streaming: 'streaming',
        program: { forwards: [TWITCH], inputs: { a: {}, b: {}, c: {}, d: {} } },
        ...obs
      }
    },
    show: { runtime: { show: SHOW, phase } }
  }
});
