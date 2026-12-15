import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { grants, moqSessions, relayLinks, relayMachines, relayNodes, relayTraffic } from '../src/db/schema.ts';
import { connectTestDatabase, startWorker } from './support/harness.ts';
import {
  exchanged,
  type ExchangeBody,
  type GrantOptions,
  type Location,
  moqGrant,
  readJson,
  relay,
  sessionId,
  type Session
} from './support/relay.ts';

// Three relays with small capacities, so their budgets are a handful of sessions: a publisher weighs 4000 kbit/s and
// a viewer 1500. London and Amsterdam's soft budgets are 7000 and hard ones 9000; New York's are twice that.
const RELAYS = [
  { node: 'ldn', url: 'https://ldn.example/', latitude: 51.51, longitude: -0.13, capacity_kbps: 10_000 },
  { node: 'ams', url: 'https://ams.example/', latitude: 52.37, longitude: 4.9, capacity_kbps: 10_000 },
  { node: 'nyc', url: 'https://nyc.example/', latitude: 40.71, longitude: -74.01, capacity_kbps: 20_000 }
];
const LONDON = { latitude: 51.5, longitude: -0.1 };
const AMSTERDAM = { latitude: 52.4, longitude: 4.9 };
const NEW_YORK = { latitude: 40.7, longitude: -74 };

const BINDINGS = { MOQ_RELAYS: JSON.stringify(RELAYS), MOQ_REVALIDATE_SECONDS: '10', MOQ_SILENCE_SECONDS: '30' };
/** Short silence window for tests that wait for a relay or session to go stale. */
const SHORT_SILENCE = { ...BINDINGS, MOQ_REVALIDATE_SECONDS: '1', MOQ_SILENCE_SECONDS: '2' };

const databaseUrl = inject('databaseUrl');
const database = connectTestDatabase(databaseUrl);
const worker = await startWorker({ connectionString: databaseUrl, bindings: BINDINGS });
const relays = relay(worker);

beforeEach(async () => {
  await worker.restart(BINDINGS);
  await database.reset();
});

afterAll(async () => {
  await worker.close();
  await database.close();
});

/** Exchange a credential at version 2. */
async function place(path: string, options: GrantOptions = {}) {
  return exchanged(await worker.exchange(moqGrant(path, options)));
}

/** The node a credential is placed on. */
async function nodeFor(path: string, options: GrantOptions = {}) {
  const { status, body } = await place(path, options);
  expect(status).toBe(200);
  return body.credentials!.moq!.node;
}

/** A publisher's grant near `location`. */
const moqGrantAt = (path: string, location: Location) => moqGrant(path, { publish: true, location });

/** A publisher placed near `location`, connected to the relay it was placed on. */
async function publish(path: string, location: Location, node?: string): Promise<Session> {
  const { body } = await place(path, { publish: true, location });
  const moq = body.credentials!.moq!;
  const session = { node: node ?? moq.node, id: sessionId(), path: `/${moq.root}`, token: moq.token };
  expect(await relays.connect(session)).toBe(200);
  return session;
}

/** A relay as `admin.relays.list` lists it. */
interface RelayState {
  node: string;
  load_kbps: number;
  state: string;
  limited_by: string | null;
  machine: MachineState | null;
}

/** A relay's machine as `admin.relays.list` gives its reading. */
interface MachineState {
  cpu: number;
  memory: number;
}

/** Record what `node`'s machine was read to be using of its CPU and memory, as of `secondsAgo`. */
async function machineReads(node: string, cpu: number, memory: number, secondsAgo = 0) {
  const machineAt = new Date(Date.now() - secondsAgo * 1000);
  const reading = { cpu, memory, memoryTotalMb: 12_000, load1: 1, machineAt };
  await database.database
    .insert(relayMachines)
    .values({ node, ...reading })
    .onConflictDoUpdate({ target: relayMachines.node, set: reading });
}

/** What `admin.relays.list` answers. */
interface RelayList {
  relays: RelayState[];
}

const relayStates = async () => {
  const { relays: listed } = await readJson<RelayList>(await worker.request('/admin/api/relays'));
  return new Map(listed.map(entry => [entry.node, entry]));
};
const stateOf = async (node: string) => {
  const state = (await relayStates()).get(node);
  if (state === undefined) throw new Error(`No relay ${node}`);
  return state;
};

describe('placement', () => {
  it('names the nearest relay to the location, or the least loaded without one', async () => {
    expect(await nodeFor('org-a/a', { publish: true, location: LONDON })).toBe('ldn');
    expect(await nodeFor('org-a/b', { publish: true, location: AMSTERDAM })).toBe('ams');
    expect(await nodeFor('org-a/c', { publish: true, location: NEW_YORK })).toBe('nyc');
    const { body } = await place('org-a/d', { publish: true });
    // Each placed 4000; New York's fraction stays lowest.
    expect(body.credentials?.moq).toMatchObject({ node: 'nyc', relay: 'https://nyc.example/' });
  });

  it('spills to the next nearest relay with headroom once the nearest is over its soft budget', async () => {
    const nodes = [];
    for (let index = 0; index < 4; index++)
      nodes.push(await nodeFor(`org-a/${index}`, { publish: true, location: LONDON }));
    expect(nodes).toEqual(['ldn', 'ams', 'nyc', 'nyc']);
  });

  it('takes the least loaded relay anywhere when every one is over its soft budget', async () => {
    // Placed loads: London 8000 (over its soft 7000), Amsterdam 8000, New York 16000 (over its soft 14000).
    for (const [node, count] of [
      ['ldn', 2],
      ['ams', 2],
      ['nyc', 4]
    ] as const) {
      for (let index = 0; index < count; index++) {
        await publish(`org-a/${node}-${index}`, LONDON, node);
      }
    }
    // A viewer (1500): London and Amsterdam would reach 0.95 of capacity, beyond their hard budgets; New York 0.875.
    expect(await nodeFor('org-a/view', { location: LONDON })).toBe('nyc');
  });

  it('refuses with a retry once nothing fits within a hard budget, and version 1 as unavailable', async () => {
    for (const [node, count] of [
      ['ldn', 2],
      ['ams', 2],
      ['nyc', 4]
    ] as const) {
      for (let index = 0; index < count; index++) await publish(`org-a/${node}-${index}`, LONDON, node);
    }
    const busy = await place('org-a/more', { publish: true, location: LONDON });
    expect(busy).toMatchObject({ status: 503, retryAfter: '15', body: { error: 'relay_busy' } });
    const v1 = await worker.exchangeAt(1, moqGrant('org-a/more', { publish: true }));
    expect(v1.status).toBe(503);
    expect((await readJson<ExchangeBody>(v1)).error).toBe('relay_unavailable');
  });

  it("holds a credential's weight on its relay until a session connects, then counts the session instead", async () => {
    const { body } = await place('org-a/camera', { publish: true, location: LONDON });
    expect((await stateOf('ldn')).load_kbps).toBe(4000);
    const moq = body.credentials!.moq!;
    const session = { node: 'ldn', id: sessionId(), path: `/${moq.root}`, token: moq.token };
    expect(await relays.connect(session)).toBe(200);
    expect((await stateOf('ldn')).load_kbps).toBe(4000);
    expect(await relays.end(session)).toBe(204);
    expect((await stateOf('ldn')).load_kbps).toBe(0);
  });

  describe('renewals', () => {
    /** A publisher near London whose session is on Amsterdam, away from where a fresh placement would put it. */
    const heldOnAmsterdam = () => publish('org-a/camera', LONDON, 'ams');
    const reservedUntil = async (grantId: string) =>
      (await database.database.select().from(grants).where(eq(grants.id, grantId)))[0]?.moqReservedUntil;

    it("stays on the relay the holder's live session at the root is on, reserving nothing", async () => {
      await heldOnAmsterdam();
      const load = (await stateOf('ams')).load_kbps;
      const { body } = await place('org-a/camera', { publish: true, location: LONDON });
      expect(body.credentials!.moq!.node).toBe('ams');
      expect(body.credentials!.moq!.fallbacks?.map(fallback => fallback.node)).toEqual(['ldn', 'nyc']);
      expect(await reservedUntil(body.grant_id!)).toBeNull();
      expect((await stateOf('ams')).load_kbps).toBe(load);
    });

    it('stays even when the relay is over its soft budget, since the session is already counted there', async () => {
      await heldOnAmsterdam();
      await publish('org-a/two', AMSTERDAM, 'ams');
      expect((await stateOf('ams')).load_kbps).toBe(8000);
      expect(await nodeFor('org-a/camera', { publish: true, location: LONDON })).toBe('ams');
    });

    it('places afresh for another subject', async () => {
      await heldOnAmsterdam();
      const other = { ...moqGrantAt('org-a/camera', LONDON), subject: 'app:someone-else' };
      expect((await exchanged(await worker.exchange(other))).body.credentials!.moq!.node).toBe('ldn');
    });

    it('places afresh at another root, or as another kind at the same root', async () => {
      await heldOnAmsterdam();
      expect(await nodeFor('org-a/elsewhere', { publish: true, location: LONDON })).toBe('ldn');
      expect(await nodeFor('org-a/camera', { kind: 'monitor', location: LONDON })).toBe('ldn');
    });

    it('places afresh, and reserves, once the session has ended', async () => {
      const session = await heldOnAmsterdam();
      expect(await relays.end(session)).toBe(204);
      const { body } = await place('org-a/camera', { publish: true, location: LONDON });
      expect(body.credentials!.moq!.node).toBe('ldn');
      expect(await reservedUntil(body.grant_id!)).not.toBeNull();
    });

    it('places afresh once the relay is being drained', async () => {
      await heldOnAmsterdam();
      await database.database.update(relayNodes).set({ drainingSince: new Date() }).where(eq(relayNodes.node, 'ams'));
      expect(await nodeFor('org-a/camera', { publish: true, location: LONDON })).toBe('ldn');
    });

    it('places afresh once the relay is silent', async () => {
      await heldOnAmsterdam();
      await database.database.update(relayNodes).set({ unreadSince: new Date() }).where(eq(relayNodes.node, 'ams'));
      expect(await nodeFor('org-a/camera', { publish: true, location: LONDON })).toBe('ldn');
    });

    it('places afresh once the session stops revalidating', async () => {
      await worker.restart(SHORT_SILENCE);
      await heldOnAmsterdam();
      await new Promise(resolve => setTimeout(resolve, 2_500));
      expect(await nodeFor('org-a/camera', { publish: true, location: LONDON })).toBe('ldn');
    });

    it('places afresh once the relay is cut off from the mesh', async () => {
      await heldOnAmsterdam();
      const observedAt = new Date();
      const link = { token: 't', tokenExpiresAt: observedAt, connected: false, observedAt };
      await database.database.insert(relayLinks).values([
        { dialer: 'ams', peer: 'nyc', ...link },
        { dialer: 'ldn', peer: 'ams', ...link },
        { dialer: 'ldn', peer: 'nyc', ...link, connected: true }
      ]);
      expect(await nodeFor('org-a/camera', { publish: true, location: LONDON })).toBe('ldn');
    });
  });

  it('weighs a path by what the relays measured of its broadcasts', async () => {
    const sampledAt = new Date();
    await database.database.insert(relayTraffic).values([
      {
        node: 'ldn',
        path: 'test/org-a/camera/live.hang',
        bytesReceived: 1,
        bytesSent: 1,
        receivedKbps: 900,
        sampledAt
      },
      // Another relay carried less of it, and a broadcast with no rate yet says nothing.
      {
        node: 'ams',
        path: 'test/org-a/camera/live.hang',
        bytesReceived: 1,
        bytesSent: 1,
        receivedKbps: 300,
        sampledAt
      },
      { node: 'ldn', path: 'test/org-a/new/live.hang', bytesReceived: 1, bytesSent: 1, sampledAt }
    ]);
    await publish('org-a/camera', LONDON);
    expect((await stateOf('ldn')).load_kbps).toBe(900);
    // A viewer of the path carries a copy of the same; paths the relays have not measured keep their defaults.
    await place('org-a/camera', { location: LONDON });
    expect((await stateOf('ldn')).load_kbps).toBe(900 + 900);
    await publish('org-a/new', LONDON);
    expect((await stateOf('ldn')).load_kbps).toBe(900 + 900 + 4000);
  });

  it('carries what a relay measured, and the weights of only the sessions newer than the measure', async () => {
    const session = await publish('org-a/camera', LONDON);
    const measure = (measuredAt: Date) =>
      database.database.update(relayNodes).set({ measuredKbps: 1200, measuredAt }).where(eq(relayNodes.node, 'ldn'));
    // A session that has just connected is not in the measure yet.
    await measure(new Date());
    expect((await stateOf('ldn')).load_kbps).toBe(1200 + 4000);
    // One that connected well before it is.
    await database.database
      .update(moqSessions)
      .set({ connectedAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(moqSessions.id, session.id));
    expect((await stateOf('ldn')).load_kbps).toBe(1200);
    // A measure gone stale is not trusted: the sessions' weights again.
    await measure(new Date(Date.now() - 10 * 60_000));
    expect((await stateOf('ldn')).load_kbps).toBe(4000);
  });

  it('releases a reservation no session takes up', async () => {
    await worker.restart({ ...BINDINGS, MOQ_RESERVATION_SECONDS: '2' });
    await place('org-a/camera', { publish: true, location: LONDON });
    expect((await stateOf('ldn')).load_kbps).toBe(4000);
    await new Promise(resolve => setTimeout(resolve, 2_100));
    expect((await stateOf('ldn')).load_kbps).toBe(0);
  });

  it("puts a viewer on its publisher's relay until that relay reaches its soft budget", async () => {
    await publish('org-a/camera', AMSTERDAM);
    // Viewers in London follow the camera to Amsterdam: 4000 + 2 × 1500 = 7000, its soft budget.
    expect(await nodeFor('org-a/camera', { location: LONDON })).toBe('ams');
    expect(await nodeFor('org-a/camera', { location: LONDON })).toBe('ams');
    expect(await nodeFor('org-a/camera', { location: LONDON })).toBe('ldn');
    // A viewer of something else, or of another organisation's path, goes to its nearest.
    expect(await nodeFor('org-a/other', { location: LONDON })).toBe('ldn');
    expect(await nodeFor('org-b/camera', { location: LONDON })).toBe('ldn');
    // A viewer of the whole organisation covers the camera's path too.
    expect(await nodeFor('org-a', { location: NEW_YORK })).toBe('nyc');
  });

  it("puts a viewer on a dual-homed publisher's first relay, not its standby, even where the standby is nearer", async () => {
    const camera = await publish('org-a/camera', AMSTERDAM);
    expect(camera.node).toBe('ams');
    // The same grant's standby link, on London.
    expect(await relays.connect({ ...camera, node: 'ldn', id: sessionId() })).toBe(200);
    expect(await nodeFor('org-a/camera', { location: LONDON })).toBe('ams');
    // Once the first link has gone, the standby is where the broadcast is.
    expect(await relays.end(camera)).toBe(204);
    await database.database.update(grants).set({ moqReservedUntil: null });
    expect(await nodeFor('org-a/camera', { location: NEW_YORK })).toBe('ldn');
  });

  it('passes over a relay whose sessions stop revalidating, until it is heard from again', async () => {
    await worker.restart(SHORT_SILENCE);
    const camera = await publish('org-a/camera', LONDON);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect((await stateOf('ldn')).state).toBe('silent');
    expect(await nodeFor('org-a/next', { publish: true, location: LONDON })).toBe('ams');
    // The silent relay's session no longer counts against it.
    expect((await stateOf('ldn')).load_kbps).toBe(0);
    expect(await relays.revalidate(camera)).toBe(200);
    expect((await stateOf('ldn')).state).toBe('ok');
    expect(await nodeFor('org-a/last', { location: LONDON })).toBe('ldn');
  });

  it('names the other relays to fall back to, those that answer first, nearest first', async () => {
    const { body } = await place('org-a/camera', { publish: true, location: LONDON });
    const moq = body.credentials!.moq!;
    expect(moq.node).toBe('ldn');
    expect(moq.fallbacks).toEqual([
      { node: 'ams', relay: 'https://ams.example/' },
      { node: 'nyc', relay: 'https://nyc.example/' }
    ]);
    // A relay the scheduled run could not read is down at once, sessions or none: passed over, and tried last.
    const at = new Date();
    await database.database
      .insert(relayNodes)
      .values({ node: 'ldn', firstSeenAt: at, lastSeenAt: at, unreadSince: at });
    expect((await stateOf('ldn')).state).toBe('silent');
    const next = await place('org-a/next', { publish: true, location: LONDON });
    expect(next.body.credentials!.moq!.node).toBe('ams');
    expect(next.body.credentials!.moq!.fallbacks?.map(fallback => fallback.node)).toEqual(['nyc', 'ldn']);
    // Read again, it is placed on as before.
    await database.database.update(relayNodes).set({ unreadSince: null }).where(eq(relayNodes.node, 'ldn'));
    expect(await nodeFor('org-a/last', { location: LONDON })).toBe('ldn');
  });

  it('still places when every relay is silent, since gatekeeper cannot tell which is alive', async () => {
    await worker.restart(SHORT_SILENCE);
    for (const location of [LONDON, AMSTERDAM, NEW_YORK]) await publish(`org-a/${location.latitude}`, location);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(await nodeFor('org-a/next', { publish: true, location: LONDON })).toBe('ldn');
  });

  it('keeps a relay that survives its only peer in placement, ahead of the silent peer', async () => {
    await worker.restart({ ...BINDINGS, MOQ_RELAYS: JSON.stringify(RELAYS.slice(0, 2)) });
    const at = new Date();
    await database.database
      .insert(relayNodes)
      .values({ node: 'ams', firstSeenAt: at, lastSeenAt: at, unreadSince: at });
    // London's one link is to Amsterdam, which is down: that says nothing of London.
    await database.database
      .insert(relayLinks)
      .values({ dialer: 'ldn', peer: 'ams', token: 't', tokenExpiresAt: at, connected: false, observedAt: at });
    expect((await stateOf('ldn')).state).toBe('ok');
    expect((await stateOf('ams')).state).toBe('silent');
    const { body } = await place('org-a/camera', { publish: true, location: AMSTERDAM });
    expect(body.credentials!.moq!.node).toBe('ldn');
    expect(body.credentials!.moq!.fallbacks?.map(fallback => fallback.node)).toEqual(['ams']);
  });

  it('places on a relay cut off from the mesh ahead of a silent one, and falls back to it first', async () => {
    const at = new Date();
    await database.database
      .insert(relayNodes)
      .values({ node: 'ams', firstSeenAt: at, lastSeenAt: at, unreadSince: at });
    // London and New York's link is down, and Amsterdam is silent: both are cut off, but both still answer.
    await database.database
      .insert(relayLinks)
      .values({ dialer: 'ldn', peer: 'nyc', token: 't', tokenExpiresAt: at, connected: false, observedAt: at });
    expect((await stateOf('ldn')).state).toBe('isolated');
    expect((await stateOf('nyc')).state).toBe('isolated');
    const { body } = await place('org-a/camera', { publish: true, location: AMSTERDAM });
    expect(body.credentials!.moq!.node).toBe('ldn');
    expect(body.credentials!.moq!.fallbacks?.map(fallback => fallback.node)).toEqual(['nyc', 'ams']);
  });

  it('refuses a session that would take its relay over its hard budget, wherever it was placed', async () => {
    await publish('org-a/one', LONDON, 'ldn');
    await publish('org-a/two', LONDON, 'ams');
    await publish('org-a/three', LONDON, 'ldn');
    // Placed on New York, but dialing London, which carries 8000: another 4000 would exceed its hard 9000.
    const { body } = await place('org-a/four', { publish: true, location: NEW_YORK });
    const moq = body.credentials!.moq!;
    expect(moq.node).toBe('nyc');
    const elsewhere = { node: 'ldn', id: sessionId(), path: `/${moq.root}`, token: moq.token };
    expect(await relays.connect(elsewhere)).toBe(403);
    expect(await relays.connect({ ...elsewhere, node: 'nyc' })).toBe(200);
  });

  it('passes over a relay whose machine is over a soft limit, and places nothing on one over a hard limit', async () => {
    // London's CPU is over its soft 0.7; Amsterdam's memory is over its hard 0.9. Both carry nothing.
    await machineReads('ldn', 0.75, 0.3);
    await machineReads('ams', 0.2, 0.95);
    expect(await nodeFor('org-a/a', { publish: true, location: LONDON })).toBe('nyc');
    expect(await stateOf('ldn')).toMatchObject({ state: 'over_soft', limited_by: 'cpu', machine: { cpu: 0.75 } });
    expect(await stateOf('ams')).toMatchObject({ state: 'over_hard', limited_by: 'memory' });
    // New York over its soft limit too: London is the only one within its hard limits, wherever the holder is.
    await machineReads('nyc', 0.8, 0.3);
    expect(await nodeFor('org-a/b', { publish: true, location: AMSTERDAM })).toBe('ldn');
    await machineReads('ldn', 0.95, 0.3);
    await machineReads('nyc', 0.95, 0.3);
    expect(await place('org-a/c', { publish: true })).toMatchObject({ status: 503, body: { error: 'relay_busy' } });
  });

  it("holds a relay to its machine's limits only while its reading is recent", async () => {
    await machineReads('ldn', 0.99, 0.99, 600);
    expect(await nodeFor('org-a/a', { publish: true, location: LONDON })).toBe('ldn');
    expect(await stateOf('ldn')).toMatchObject({ state: 'ok', limited_by: null, machine: null });
  });

  it('refuses a session on a relay whose machine is over a hard limit, and keeps the ones running', async () => {
    const camera = await publish('org-a/camera', LONDON);
    const { body } = await place('org-a/next', { publish: true, location: LONDON });
    const moq = body.credentials!.moq!;
    await machineReads('ldn', 0.95, 0.3);
    const next = { node: 'ldn', id: sessionId(), path: `/${moq.root}`, token: moq.token };
    expect(await relays.connect(next)).toBe(403);
    expect(await relays.connect({ ...next, node: 'ams' })).toBe(200);
    expect(await relays.revalidate(camera)).toBe(200);
  });

  it("never closes a running session for its relay's budget", async () => {
    const camera = await publish('org-a/camera', LONDON);
    const smaller = RELAYS.map(entry => ({ ...entry, capacity_kbps: 1_000 }));
    await worker.restart({ ...BINDINGS, MOQ_RELAYS: JSON.stringify(smaller) });
    expect(await relays.revalidate(camera)).toBe(200);
    expect((await stateOf('ldn')).state).toBe('over_hard');
  });
});
