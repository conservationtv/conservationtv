import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { moqSessions, usage } from '../src/db/schema.ts';
import { connectTestDatabase, CONSUMER_TOKEN, OTHER_CONSUMER, startWorker } from './support/harness.ts';
import { exchanged, type GrantOptions, moqGrant, readJson, relay, sessionId, type Session } from './support/relay.ts';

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

/** An organisation's limits, as `quotas.set` takes them. */
interface Limits {
  max_sessions: number | null;
  max_monthly_bytes: number | null;
}

/** What counts against a quota now. */
interface Usage {
  sessions: number;
  monthly_bytes: number;
}

/** A quota as `quotas.get` lists it. */
interface Quota extends Limits {
  organisation: string;
  used: Usage;
}

/** What `quotas.get` answers. */
interface QuotaList {
  quotas: Quota[];
}

const setQuota = async (organisation: string, limits: Limits, token = CONSUMER_TOKEN) => {
  const response = await worker.request(`/quotas/${organisation}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(limits)
  });
  return { status: response.status, body: await readJson<Quota>(response) };
};

const quotas = async (token = CONSUMER_TOKEN) => {
  const response = await worker.request('/quotas', { headers: { authorization: `Bearer ${token}` } });
  return (await readJson<QuotaList>(response)).quotas;
};

/** A credential for the organisation's path, then a session of it on `local`. */
async function credential(path: string, options: GrantOptions = { publish: true }) {
  const exchange = await exchanged(await worker.exchange(moqGrant(path, options)));
  const moq = exchange.body.credentials?.moq;
  const session: Session | undefined = moq && {
    node: moq.node,
    id: sessionId(),
    path: `/${moq.root}`,
    token: moq.token
  };
  return { ...exchange, session };
}

describe('quotas', () => {
  it("sets and reads an organisation's limits, within the consumer's namespace", async () => {
    const set = await setQuota('org-a', { max_sessions: 2, max_monthly_bytes: 1_000_000 });
    expect(set).toEqual({
      status: 200,
      body: expect.objectContaining({
        namespace: 'test',
        organisation: 'org-a',
        max_sessions: 2,
        max_monthly_bytes: 1_000_000,
        used: { sessions: 0, monthly_bytes: 0 },
        updated_by: 'consumer:test'
      })
    });
    expect(await quotas()).toHaveLength(1);
    expect(await quotas(OTHER_CONSUMER.token)).toEqual([]);
    expect((await setQuota('org-a', { max_sessions: -1, max_monthly_bytes: null })).status).toBe(400);
    expect((await setQuota('../x', { max_sessions: 1, max_monthly_bytes: null })).status).toBe(404);
  });

  it('refuses a credential over the concurrent-session quota, then its session at the relay', async () => {
    await setQuota('org-a', { max_sessions: 1, max_monthly_bytes: null });
    const first = await credential('org-a/one');
    expect(await relays.connect(first.session!)).toBe(200);
    const second = await credential('org-a/two');
    expect(second).toMatchObject({ status: 403, body: { error: 'quota_exceeded' } });
    // A credential issued before the limit, or by version 1, is still refused when its session connects.
    const v1 = await exchanged(await worker.exchangeAt(1, moqGrant('org-a/three', { publish: true })));
    expect(v1.status).toBe(200);
    const late = {
      node: 'local',
      id: sessionId(),
      path: `/${v1.body.credentials!.moq!.root}`,
      token: v1.body.credentials!.moq!.token
    };
    expect(await relays.connect(late)).toBe(403);
    // Other organisations and kinds that carry no media are unaffected.
    expect((await credential('org-b/one')).status).toBe(200);
    expect((await credential('org-a', { kind: 'monitor' })).status).toBe(200);
    expect((await quotas())[0].used.sessions).toBe(1);
  });

  it("admits a holder's reconnect to the same relay node while its old session drains, at the limit", async () => {
    await setQuota('org-a', { max_sessions: 1, max_monthly_bytes: null });
    const { session: draining } = await credential('org-a/camera');
    expect(await relays.connect(draining!)).toBe(200);
    // A relay handing off to its next generation: the same node, a new session id, the same grant.
    const reconnected = { ...draining!, id: sessionId() };
    expect(await relays.connect(reconnected)).toBe(200);
    // Each keeps running through the overlap: only the old session drains.
    expect(await relays.revalidate(reconnected)).toBe(200);
    expect(await relays.revalidate(draining!)).toBe(200);

    // Another holder at the limit is still refused on that node, and the same holder on another node is a new session.
    const v1 = await exchanged(await worker.exchangeAt(1, moqGrant('org-a/other', { publish: true })));
    const other = {
      node: 'local',
      id: sessionId(),
      path: `/${v1.body.credentials!.moq!.root}`,
      token: v1.body.credentials!.moq!.token
    };
    expect(await relays.connect(other)).toBe(403);

    // Once the old session has drained, the reconnected one counts alone.
    expect(await relays.end(draining!)).toBe(204);
    expect((await quotas())[0].used.sessions).toBe(1);
  });

  it('counts a holder on two relays once, at connect and revalidation, and each other holder apart', async () => {
    await setQuota('org-a', { max_sessions: 2, max_monthly_bytes: null });
    const { session: primary } = await credential('org-a/camera');
    expect(await relays.connect(primary!)).toBe(200);
    // A dual-homed publisher: the same grant's standby link on another relay.
    const standby = { ...primary!, node: 'elsewhere', id: sessionId() };
    expect(await relays.connect(standby)).toBe(200);
    expect((await quotas())[0].used.sessions).toBe(1);

    // Another holder, on two relays as well, takes the second place; a third holder is refused on either relay.
    const { session: second } = await credential('org-a/second');
    expect(await relays.connect(second!)).toBe(200);
    expect(await relays.connect({ ...second!, node: 'elsewhere', id: sessionId() })).toBe(200);
    expect((await quotas())[0].used.sessions).toBe(2);
    const v1 = await exchanged(await worker.exchangeAt(1, moqGrant('org-a/third', { publish: true })));
    const third = {
      node: 'local',
      id: sessionId(),
      path: `/${v1.body.credentials!.moq!.root}`,
      token: v1.body.credentials!.moq!.token
    };
    expect(await relays.connect(third)).toBe(403);
    expect(await relays.connect({ ...third, node: 'elsewhere', id: sessionId() })).toBe(403);

    // Every link keeps running at its revalidation.
    for (const session of [primary!, standby]) expect(await relays.revalidate(session)).toBe(200);
  });

  it("weighs a holder's link to a second relay at nothing, and a handoff on the same relay at full weight", async () => {
    const { session: primary } = await credential('org-a/camera');
    expect(await relays.connect(primary!)).toBe(200);
    const standby = { ...primary!, node: 'elsewhere', id: sessionId() };
    expect(await relays.connect(standby)).toBe(200);
    const handoff = { ...primary!, id: sessionId() };
    expect(await relays.connect(handoff)).toBe(200);
    const { session: other } = await credential('org-a/other');
    expect(await relays.connect(other!)).toBe(200);

    const weights = new Map(
      (
        await database.database.select({ id: moqSessions.id, weightKbps: moqSessions.weightKbps }).from(moqSessions)
      ).map(row => [row.id, row.weightKbps])
    );
    expect(weights.get(primary!.id)).toBe(4000);
    expect(weights.get(standby.id)).toBe(0);
    // The relay's next generation replaces its old session, which drains.
    expect(weights.get(handoff.id)).toBe(4000);
    expect(weights.get(other!.id)).toBe(4000);
  });

  it("covers at most one draining session beside a holder's live one on a relay", async () => {
    await setQuota('org-a', { max_sessions: 1, max_monthly_bytes: null });
    const { session: first } = await credential('org-a/camera');
    const draining = { ...first!, node: 'local' };
    expect(await relays.connect(draining)).toBe(200);
    // A relay handing off: the same node, a new session id, the same grant.
    const handoff = { ...draining, id: sessionId() };
    expect(await relays.connect(handoff)).toBe(200);
    // A third concurrent session of the chain on that relay is no handoff: it counts apart, over the limit.
    const third = { ...draining, id: sessionId() };
    expect(await relays.connect(third)).toBe(403);
    expect((await quotas())[0].used.sessions).toBe(1);
    // Both covered sessions keep running at their revalidation.
    for (const session of [draining, handoff]) expect(await relays.revalidate(session)).toBe(200);
  });

  it("covers a holder's links to two relays, but counts and weighs a link to a third apart", async () => {
    const mesh = [
      { node: 'local', url: 'https://local.example/', latitude: 0, longitude: 0, capacity_kbps: 100_000 },
      { node: 'elsewhere', url: 'https://elsewhere.example/', latitude: 0, longitude: 1, capacity_kbps: 100_000 },
      // Too small to carry a publisher within its hard budget, but enough for a standby, which weighs nothing.
      { node: 'small', url: 'https://small.example/', latitude: 0, longitude: 2, capacity_kbps: 1_000 }
    ];
    await worker.restart({ MOQ_RELAYS: JSON.stringify(mesh) });
    await setQuota('org-a', { max_sessions: 1, max_monthly_bytes: null });
    const { session } = await credential('org-a/camera');
    const primary = { ...session!, node: 'local' };
    expect(await relays.connect(primary)).toBe(200);
    const standby = { ...primary, node: 'small', id: sessionId() };
    expect(await relays.connect(standby)).toBe(200);
    expect((await quotas())[0].used.sessions).toBe(1);
    // A third relay is no standby: it counts against the quota apart, and is refused at the limit.
    const third = { ...primary, node: 'elsewhere', id: sessionId() };
    expect(await relays.connect(third)).toBe(403);

    // Without a session limit it is admitted, at full weight.
    await setQuota('org-a', { max_sessions: null, max_monthly_bytes: null });
    expect(await relays.connect(third)).toBe(200);
    const weights = new Map(
      (
        await database.database.select({ id: moqSessions.id, weightKbps: moqSessions.weightKbps }).from(moqSessions)
      ).map(row => [row.id, row.weightKbps])
    );
    expect(weights.get(standby.id)).toBe(0);
    expect(weights.get(third.id)).toBe(4000);
    expect((await quotas())[0].used.sessions).toBe(2);
  });

  it("checks a holder's link to a third relay against that relay's hard budget", async () => {
    const mesh = [
      { node: 'local', url: 'https://local.example/', latitude: 0, longitude: 0, capacity_kbps: 100_000 },
      { node: 'elsewhere', url: 'https://elsewhere.example/', latitude: 0, longitude: 1, capacity_kbps: 100_000 },
      { node: 'small', url: 'https://small.example/', latitude: 0, longitude: 2, capacity_kbps: 1_000 }
    ];
    await worker.restart({ MOQ_RELAYS: JSON.stringify(mesh) });
    const { session } = await credential('org-a/camera');
    const primary = { ...session!, node: 'local' };
    expect(await relays.connect(primary)).toBe(200);
    expect(await relays.connect({ ...primary, node: 'elsewhere', id: sessionId() })).toBe(200);
    // On a third relay it weighs 4000, over the small relay's hard budget.
    expect(await relays.connect({ ...primary, node: 'small', id: sessionId() })).toBe(403);
  });

  it('closes the newest sessions over a lowered limit at their revalidation', async () => {
    const sessions: Session[] = [];
    for (const path of ['org-a/one', 'org-a/two', 'org-a/three']) {
      const { session } = await credential(path);
      expect(await relays.connect(session!)).toBe(200);
      sessions.push(session!);
    }
    await setQuota('org-a', { max_sessions: 2, max_monthly_bytes: null });
    const statuses = [];
    for (const session of sessions) statuses.push(await relays.revalidate(session));
    expect(statuses).toEqual([200, 200, 403]);
  });

  it('refuses media once the month is over its bytes, but still admits monitors and stats', async () => {
    const period = `${new Date().toISOString().slice(0, 7)}-01`;
    await database.database.insert(usage).values({
      namespace: 'test',
      organisation: 'org-a',
      period,
      bytesSent: 600,
      bytesReceived: 500,
      sessionSeconds: 1,
      sessions: 1
    });
    await setQuota('org-a', { max_sessions: null, max_monthly_bytes: 1_000 });
    expect(await credential('org-a/camera')).toMatchObject({ status: 403, body: { error: 'quota_exceeded' } });
    expect((await credential('org-a', { kind: 'monitor' })).status).toBe(200);
    const stats = await worker.exchange({
      subject: 'app:test',
      requested_capabilities: { moq: { root: 'org-a', publish: [], subscribe: [''], stats: true } },
      expires_in: 60
    });
    expect(stats.status).toBe(200);
    expect((await quotas())[0].used.monthly_bytes).toBe(1_100);
  });

  it("counts a live session's estimated bytes, and closes it once they pass the quota", async () => {
    // 4000 kbit/s is 500 kB a second: a session a second old has moved about half of this.
    await setQuota('org-a', { max_sessions: null, max_monthly_bytes: 1_000_000 });
    const { session } = await credential('org-a/camera');
    expect(await relays.connect(session!)).toBe(200);
    expect(await relays.revalidate(session!)).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 2_100));
    expect(await relays.revalidate(session!)).toBe(403);
  });
});
