import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { moqSessions, relayNodes, usage } from '../src/db/schema.ts';
import { connectTestDatabase, CONSUMER_TOKEN, OTHER_CONSUMER, startWorker } from './support/harness.ts';
import {
  exchanged,
  type GrantOptions,
  moqGrant,
  readJson,
  relay,
  sessionId,
  signedPeerToken,
  type Session
} from './support/relay.ts';

const databaseUrl = inject('databaseUrl');
const database = connectTestDatabase(databaseUrl);
const worker = await startWorker({ connectionString: databaseUrl });
const relays = relay(worker);

beforeEach(async () => {
  await worker.restart({});
  await database.reset();
});

afterAll(async () => {
  await worker.close();
  await database.close();
});

/** A session of a fresh grant for `path` in the test namespace, on `local`. */
async function session(path = 'org-a/camera', options: GrantOptions = { publish: true }) {
  const { body } = await exchanged(await worker.exchange(moqGrant(path, options)));
  const credential = body.credentials!.moq!;
  return {
    node: credential.node,
    id: sessionId(),
    path: `/${credential.root}`,
    token: credential.token
  } satisfies Session;
}

/** What `sessions.list` and `usage.get` answer, as these tests read them. */
interface Records {
  sessions: object[];
  month: string;
  organisations: object[];
}

const get = async (path: string, token = CONSUMER_TOKEN) => {
  const response = await worker.request(path, { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, body: await readJson<Records>(response) };
};

describe('the session ledger', () => {
  it('records a session from its connect to its end, with its tenant and kind', async () => {
    const camera = await session();
    expect(await relays.connect(camera)).toBe(200);
    const [row] = await database.database.select().from(moqSessions);
    expect(row).toMatchObject({
      node: 'local',
      id: camera.id,
      namespace: 'test',
      organisation: 'org-a',
      subject: 'app:test',
      path: '/test/org-a/camera',
      kind: 'publisher',
      weightKbps: 4000,
      endedAt: null
    });
    expect(await relays.revalidate(camera)).toBe(200);
    expect(await relays.end(camera, { sent: 1_000, received: 9_000, duration: 90 })).toBe(204);
    const [ended] = await database.database.select().from(moqSessions);
    expect(ended).toMatchObject({ endReason: 'closed', bytesSent: 1_000, bytesReceived: 9_000, durationSeconds: 90 });
    expect(ended?.endedAt).toBeInstanceOf(Date);
  });

  it("adds each ended session to its tenant's usage for the month, once", async () => {
    const first = await session();
    const second = await session('org-a/other', { kind: 'viewer' });
    for (const each of [first, second]) await relays.connect(each);
    await relays.end(first, { sent: 100, received: 1_000, duration: 60 });
    await relays.end(second, { sent: 50, received: 0, duration: 30 });
    // A relay repeating an end changes nothing.
    await relays.end(second, { sent: 50, received: 0, duration: 30 });
    const rows = await database.database.select().from(usage);
    expect(rows).toEqual([
      expect.objectContaining({
        namespace: 'test',
        organisation: 'org-a',
        bytesSent: 150,
        bytesReceived: 1_000,
        sessionSeconds: 90,
        sessions: 2
      })
    ]);
    const { status, body } = await get('/usage');
    expect(status).toBe(200);
    expect(body).toEqual({
      month: new Date().toISOString().slice(0, 7),
      organisations: [
        { namespace: 'test', organisation: 'org-a', bytes_sent: 150, bytes_received: 1_000, minutes: 1.5, sessions: 2 }
      ]
    });
  });

  it('weighs one-shot HTTP sessions as nothing', async () => {
    const check = { ...(await session('org-a', { kind: 'monitor' })), transport: 'http' };
    expect(await relays.connect(check)).toBe(200);
    const [row] = await database.database.select().from(moqSessions);
    expect(row).toMatchObject({ kind: 'monitor', weightKbps: 0, transport: 'http' });
  });

  it('records peer sessions without a tenant, as their relay heartbeat, by the relay that dialed', async () => {
    const mesh = [
      { node: 'relay-1', url: 'https://relay-1.example/', latitude: 51.5, longitude: -0.1, capacity_kbps: 10_000 },
      { node: 'relay-2', url: 'https://relay-2.example/', latitude: 52.4, longitude: 4.9, capacity_kbps: 10_000 }
    ];
    await worker.restart({ MOQ_RELAYS: JSON.stringify(mesh) });
    const token = await signedPeerToken('relay-1', 'relay-2');
    const peer = { node: 'relay-2', id: sessionId(), path: '/', token };
    expect(await relays.connect(peer)).toBe(200);
    const [row] = await database.database.select().from(moqSessions).where(eq(moqSessions.node, 'relay-2'));
    expect(row).toMatchObject({
      kind: 'peer',
      weightKbps: 0,
      namespace: null,
      organisation: null,
      grantId: null,
      subject: 'relay:relay-1'
    });
    const nodes = await database.database.select().from(relayNodes);
    expect(nodes).toEqual([expect.objectContaining({ node: 'relay-2', silentSince: null })]);
  });

  it('does not record a refused session', async () => {
    const camera = await session();
    expect(await relays.connect({ ...camera, path: '/test/org-b' })).toBe(403);
    expect(await database.database.select().from(moqSessions)).toEqual([]);
  });

  it("lists only the consumer's own namespace's live sessions", async () => {
    const camera = await session();
    await relays.connect(camera);
    const { status, body } = await get('/sessions');
    expect(status).toBe(200);
    expect(body.sessions).toEqual([
      expect.objectContaining({
        node: 'local',
        id: camera.id,
        organisation: 'org-a',
        subject: 'app:test',
        path: '/test/org-a/camera',
        kind: 'publisher',
        live: true
      })
    ]);
    expect((await get('/sessions?organisation=org-b')).body.sessions).toEqual([]);
    expect((await get('/sessions', OTHER_CONSUMER.token)).body.sessions).toEqual([]);
    expect((await get('/sessions', 'wrong')).status).toBe(401);
  });
});
