import { readFileSync } from 'node:fs';

import { bearer, Client } from '@conservationtv/studio-sdk';

import {
  CAMERAS,
  NODE_NAMES,
  NODES,
  type NodeName,
  PROGRAMME,
  SINK_KEY,
  STUDIO_API_URL,
  TOKEN_FILE
} from './config.ts';
import { type LabState, type Studio, type StudioDraft, studioOf } from './state.ts';

// The lab's organisation on the lab's API, made through the studio SDK as the lab's account (dev/sign-in.sh).
// The organisation is the lab's own, so nothing here touches another organisation.

let client: Client | undefined = undefined;

/** The lab account's session token, as dev/sign-in.sh wrote it. */
function sessionToken(): string {
  try {
    return readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    throw new Error('No session on the lab API: run dev/sign-in.sh');
  }
}

export function studio(): Client {
  if (client) return client;
  client = new Client({ baseUrl: STUDIO_API_URL, auth: bearer(sessionToken()) });
  return client;
}

/** The result of a call, or a thrown error carrying what the API said. */
export async function ok<T>(call: Promise<T | Error>, what: string): Promise<T> {
  const result = await call;
  if (result instanceof Error) {
    const detail = 'body' in result ? result.body : undefined;
    throw new Error(`${what}: ${result.message}${detail ? ` ${JSON.stringify(detail)}` : ''}`, { cause: result });
  }
  return result;
}

/** A device's key as the agent takes it: 32 bytes of hex (the API answers base64url). */
function toHex(key: string): string {
  if (/^[0-9a-f]{64}$/i.test(key)) return key.toLowerCase();
  const bytes = Buffer.from(key, 'base64url');
  if (bytes.length !== 32) throw new Error(`A private key of ${bytes.length} bytes, not 32`);
  return bytes.toString('hex');
}

/** The lab's organisation, made if it is missing. */
async function organisationOf(s: StudioDraft, save: () => void): Promise<string> {
  if (s.organisationId) return s.organisationId;
  const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const organisation = await ok(
    studio().organisations.create.v1({ name: `ha-lab-${stamp}`, displayName: `HA Lab ${stamp}` }),
    'create organisation'
  );
  s.organisationId = organisation.id;
  save();
  return organisation.id;
}

/** The site's network, made if it is missing. */
async function networkOf(s: StudioDraft, id: string, save: () => void): Promise<string> {
  if (s.networkId) return s.networkId;
  const network = await ok(studio().organisations.networks.create.v1({ id, name: 'Site' }), 'create network');
  s.networkId = network.id;
  save();
  return network.id;
}

/** An agent, with its key, for every gateway and output node that has none yet. */
async function makeAgents(s: StudioDraft, id: string, networkId: string, save: () => void): Promise<void> {
  const api = studio();
  for (const name of NODE_NAMES) {
    const role = NODES[name].role;
    if (role !== 'gateway' && role !== 'output') continue;
    if (s.agents[name]) continue;
    const agent = await ok(api.organisations.agents.create.v1({ id, name, networkId }), `create agent ${name}`);
    const pair = await ok(api.organisations.devices.getKeyPair.v1({ id, deviceId: agent.id }), `key pair ${name}`);
    s.agents[name] = { id: agent.id, secretHex: toHex(pair.privateKey) };
    save();
  }
}

/** The site's gateway: a network comes with a MediaMTX gateway of its own, which its active agent runs. */
async function gatewayOf(s: StudioDraft, id: string, networkId: string, save: () => void): Promise<string> {
  if (s.gatewayId) return s.gatewayId;
  const gateways = await ok(studio().organisations.gateways.list.v2({ id, networkId }), 'list gateways');
  const site = gateways.gateways.find(g => g.kind === 'mediamtx' && g.networkId === networkId);
  if (!site) throw new Error('The network has no MediaMTX gateway of its own');
  s.gatewayId = site.id;
  save();
  return site.id;
}

/**
 * The cameras that are missing, and every camera's stream: a camera comes with a stream of its own, delivered at its
 * network's gateway and at conservationtv's relays.
 */
async function makeCameras(s: StudioDraft, id: string, networkId: string, save: () => void): Promise<void> {
  const api = studio();
  for (const camera of CAMERAS) {
    if (s.cameras[camera]) continue;
    const made = await ok(
      api.organisations.cameras.create.v2({
        id,
        name: camera,
        networkId,
        settings: { driver: 'rtsp', url: `rtsp://${NODES.cam.lan}:8554/${camera}` }
      }),
      `create camera ${camera}`
    );
    s.cameras[camera] = made.id;
    save();
  }
  const streams = await ok(api.organisations.streams.list.v2({ id }), 'list streams');
  for (const camera of CAMERAS) {
    const own = streams.streams.find(st => st.sourceDeviceId === s.cameras[camera]);
    if (!own) throw new Error(`Camera ${camera} has no stream`);
    s.streams[camera] = own.id;
  }
  save();
}

/** The show: a new one has every stream in its lineup and a clock layer, and four slots put the four cameras on screen. */
async function showOf(s: StudioDraft, id: string, save: () => void): Promise<string> {
  if (s.showId) return s.showId;
  const api = studio();
  const show = await ok(api.organisations.shows.create.v1({ id, name: 'Lab show' }), 'create show');
  s.showId = show.id;
  save();
  await ok(api.organisations.shows.controls.update.v1({ id, showId: show.id, slots: 4 }), 'show slots');
  return show.id;
}

/** The channel the programme is forwarded to: the sink's RTMP server. */
async function channelOf(s: StudioDraft, id: string, save: () => void): Promise<string> {
  if (s.channelId) return s.channelId;
  const channel = await ok(
    studio().organisations.channels.create.v1({
      id,
      name: 'Lab sink',
      url: `rtmp://${NODES.sink.lan}:1935/live`,
      key: SINK_KEY
    }),
    'create channel'
  );
  s.channelId = channel.id;
  save();
  return channel.id;
}

/** What an output is made from: the organisation, the show it renders, and the gateway its inputs come from. */
interface OutputParts {
  id: string;
  showId: string;
  gatewayId: string;
}

/** The output: the show rendered natively as the programme, its inputs read at the site's gateway. */
async function outputOf(s: StudioDraft, parts: OutputParts, save: () => void): Promise<string> {
  if (s.outputId) return s.outputId;
  const output = await ok(
    studio().organisations.outputs.create.v2({
      id: parts.id,
      name: 'Lab programme',
      control: 'show',
      showId: parts.showId,
      renderer: 'native',
      inputGatewayId: parts.gatewayId,
      ...PROGRAMME
    }),
    'create output'
  );
  s.outputId = output.id;
  save();
  return output.id;
}

/** The output's forward to the channel, made if it is missing. */
async function makeForward(
  s: StudioDraft,
  id: string,
  outputId: string,
  channelId: string,
  save: () => void
): Promise<void> {
  if (s.forwardId) return;
  const forward = await ok(
    studio().organisations.outputs.forwards.create.v1({ id, outputId, channelId, enabled: true }),
    'create forward'
  );
  s.forwardId = forward.id;
  save();
}

/** Makes whatever of the lab's organisation is missing, recording each id in the state as it goes. */
export async function setUpStudio(state: LabState, save: () => void): Promise<Studio> {
  const api = studio();
  if (state.studio === undefined) state.studio = { agents: {}, cameras: {}, streams: {} };
  const s = state.studio;

  const id = await organisationOf(s, save);
  const networkId = await networkOf(s, id, save);
  await makeAgents(s, id, networkId, save);
  const gatewayId = await gatewayOf(s, id, networkId, save);

  await ok(
    api.organisations.networks.setActiveAgent.v1({ id, networkId, agentId: s.agents['gw-a']!.id }),
    'set active agent'
  );

  await makeCameras(s, id, networkId, save);
  const showId = await showOf(s, id, save);
  const channelId = await channelOf(s, id, save);
  const outputId = await outputOf(s, { id, showId, gatewayId }, save);
  await makeForward(s, id, outputId, channelId, save);

  await ok(
    api.organisations.outputs.setDevice.v1({ id, outputId, deviceId: s.agents['out-a']!.id }),
    'set output device'
  );

  return studioOf(state);
}

export async function setActiveAgent(s: Studio, node: NodeName): Promise<void> {
  await ok(
    studio().organisations.networks.setActiveAgent.v1({
      id: s.organisationId,
      networkId: s.networkId,
      agentId: s.agents[node]!.id
    }),
    `active agent ${node}`
  );
}

export async function setOutputDevice(s: Studio, node: NodeName): Promise<void> {
  await ok(
    studio().organisations.outputs.setDevice.v1({
      id: s.organisationId,
      outputId: s.outputId,
      deviceId: s.agents[node]!.id
    }),
    `output device ${node}`
  );
}

/** One check's verdict within a transition. */
export interface Finding {
  check: string;
  health: string;
  summary: string;
}

export interface Transition {
  id: string;
  subjectId: string;
  at: string;
  health: string;
  activity: string;
  previousHealth: string | null;
  findings: Finding[];
}

/** Where a page of transitions ends: the next page is asked for from before it. */
interface TransitionCursor {
  before?: string;
  beforeId?: string;
}

/** The organisation's health transitions at or after `since`, oldest first. */
export async function transitionsSince(s: Studio, since: number): Promise<Transition[]> {
  const found: Transition[] = [];
  let cursor: TransitionCursor = {};
  for (let page = 0; page < 20; page++) {
    // Pages come newest first: keep what is at or after `since`, and stop at an empty page or one that reaches
    // back past it. Twenty pages at most.
    const got = await ok(
      studio().organisations.subjects.transitions.list.v1({
        id: s.organisationId,
        limit: 100,
        before: cursor.before,
        beforeId: cursor.beforeId
      }),
      'transitions'
    );
    const items: Transition[] = got.transitions;
    if (items.length === 0) break;
    for (const t of items) if (Date.parse(t.at) >= since) found.push(t);
    const last = items.at(-1)!;
    if (Date.parse(last.at) < since) break;
    cursor = { before: last.at, beforeId: last.id };
  }
  return found.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Where the site gateway's servers are reached now: empty while no agent holds a lease. */
export async function gatewayEndpoints(s: Studio): Promise<string[]> {
  const got = await ok(
    studio().organisations.gateways.listEndpoints.v1({ id: s.organisationId, gatewayId: s.gatewayId }),
    'gateway endpoints'
  );
  return (got.endpoints ?? []).map(e => e.url);
}

export interface SubjectState {
  subjectId: string;
  health: string;
  freshness: string;
}

/** Every subject's health now, and whether what it rests on is fresh: a silent reporter's subjects go stale. */
export async function subjectStates(s: Studio): Promise<SubjectState[]> {
  const got = await ok(studio().organisations.subjects.states.list.v2({ id: s.organisationId }), 'states');
  return got.states.map(st => ({ subjectId: st.subjectId, health: st.health, freshness: st.freshness }));
}

export async function activeAgent(s: Studio): Promise<string | null> {
  const network = await ok(
    studio().organisations.networks.get.v1({ id: s.organisationId, networkId: s.networkId }),
    'network'
  );
  return network.activeAgent?.id ?? null;
}

export async function outputDevice(s: Studio): Promise<string | null> {
  const got = await studio().organisations.outputs.getDevice.v1({ id: s.organisationId, outputId: s.outputId });
  if (got instanceof Error) return null;
  return got.deviceId ?? null;
}
