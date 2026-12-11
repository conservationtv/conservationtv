import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Client } from '@conservationtv/controlplane-sdk';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Dial, type MoqClient, publisher, viewer } from './support/clients.ts';
import { type GatekeeperServer, type GrantV2, startGatekeeper } from './support/gatekeeper.ts';
import { type StartedMoqCluster, startMoqCluster } from './support/relays.ts';

// Three real relays, clustered as fleet deploys them, with real MoQ clients (the moq CLI) publishing and viewing
// through them. Each relay is given a small capacity, so a handful of sessions reach its budgets deterministically:
// with the default weights a publisher is 4000 kbit/s and a viewer 1500, and each relay's soft budget is 7000 and its
// hard budget 9000. Relays revalidate every 2 seconds and are taken as silent after 6 without a word.

const LONDON = { latitude: 51.5, longitude: -0.1 };
const AMSTERDAM = { latitude: 52.4, longitude: 4.9 };
const NEW_YORK = { latitude: 40.7, longitude: -74 };
const RELAYS = [
  { node: 'moq-a', location: LONDON },
  { node: 'moq-b', location: AMSTERDAM },
  { node: 'moq-c', location: NEW_YORK }
];
const SILENCE_SECONDS = 6;

const gatekeeper: GatekeeperServer = await startGatekeeper(
  {
    MOQ_RELAYS: JSON.stringify(
      RELAYS.map(({ node, location }) => ({ node, url: `https://${node}/`, ...location, capacity_kbps: 10_000 }))
    ),
    MOQ_REVALIDATE_SECONDS: '2',
    MOQ_SILENCE_SECONDS: String(SILENCE_SECONDS)
  },
  { internalNodes: RELAYS.map(relay => relay.node) }
);
const cluster: StartedMoqCluster = await startMoqCluster(
  gatekeeper,
  RELAYS.map(relay => relay.node)
);
const client: Client = gatekeeper.client;
const clients: MoqClient[] = [];

afterAll(async () => {
  await cluster.stop();
  await gatekeeper.stop();
});

beforeEach(async () => {
  await gatekeeper.reset();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map(each => each.stop()));
});

/** What a test asks a credential for. */
interface Ask {
  publish?: boolean;
  location: typeof LONDON;
}

/** A credential for `path` in the organisation `org-a`, placed by gatekeeper. */
async function credential(path: string, ask: Ask) {
  const grant: GrantV2 = {
    subject: 'app:cluster-test',
    requested_capabilities: { moq: { root: path, publish: ask.publish ? [''] : [], subscribe: [''] } },
    expires_in: 300,
    location: ask.location
  };
  const { credentials } = await gatekeeper.exchangeLatest(grant);
  const moq = credentials.moq;
  if (moq === undefined) throw new Error('No MoQ credential was issued');
  return moq;
}

/** Dial `node` (the credential's own relay by default) with the credential. */
const dial = (moq: Awaited<ReturnType<typeof credential>>, node = moq.node): Dial => ({
  node,
  root: moq.root,
  token: moq.token
});

/** Start a client, stopped after the test. */
function started(each: MoqClient): MoqClient {
  clients.push(each);
  return each;
}

/** The ledger's live sessions, as the consumer reads them. */
async function liveSessions() {
  const result = await client.sessions.list.v1({});
  if (result instanceof Error) throw result;
  return result.sessions.filter(session => session.live);
}

/** Wait until the ledger holds a live session of `kind` for the root on the node. */
async function admitted(root: string, node: string, kind: string) {
  await expect
    .poll(
      async () =>
        (await liveSessions()).some(
          session => session.path === `/${root}` && session.node === node && session.kind === kind
        ),
      { timeout: 30_000, interval: 250 }
    )
    .toBe(true);
}

/** Each relay's state as the admin API reports it. */
async function relayState(node: string) {
  const result = await client.admin.relays.list.v1();
  if (result instanceof Error) throw result;
  return result.relays.find(relay => relay.node === node)?.state;
}

const docker = promisify(execFile);

/** How many times gatekeeper refused a session of `root` at a relay's connect (or another event's) callout. */
function refusals(root: string, event = 'connect'): number {
  return gatekeeper.callouts.filter(callout => {
    const request = JSON.parse(callout.body);
    return callout.status === 403 && request.event === event && request.path === `/${root}`;
  }).length;
}

/** Whether a client is still running a few seconds on. */
async function stillRunning(each: MoqClient): Promise<boolean> {
  const running = new Promise(resolve => setTimeout(() => resolve('running'), 3_000));
  return (await Promise.race([each.exited, running])) === 'running';
}

describe('placement across a real cluster', () => {
  it('fills the nearest relay, keeps viewers with their publisher, and spills to the next nearest', async () => {
    const camera = await credential('org-a/camera', { publish: true, location: LONDON });
    expect(camera.node).toBe('moq-a');
    started(publisher(cluster, dial(camera)));
    await admitted(camera.root, 'moq-a', 'publisher');

    // A viewer in New York of the London camera joins it on moq-a: 4000 + 1500 is within its soft budget.
    const watching = await credential('org-a/camera', { location: NEW_YORK });
    expect(watching.node).toBe('moq-a');
    started(viewer(cluster, dial(watching)));
    await admitted(watching.root, 'moq-a', 'viewer');

    // Another London camera would take moq-a to 9500: it goes to Amsterdam, and the next to New York.
    const second = await credential('org-a/second', { publish: true, location: LONDON });
    expect(second.node).toBe('moq-b');
    started(publisher(cluster, dial(second)));
    await admitted(second.root, 'moq-b', 'publisher');
    const third = await credential('org-a/third', { publish: true, location: LONDON });
    expect(third.node).toBe('moq-c');
  });

  it('refuses a real session that would take its relay over the hard budget, and keeps the others running', async () => {
    const first = await credential('org-a/one', { publish: true, location: LONDON });
    const second = await credential('org-a/two', { publish: true, location: LONDON });
    const running = [
      started(publisher(cluster, dial(first, 'moq-a'))),
      started(publisher(cluster, dial(second, 'moq-a')))
    ];
    await admitted(first.root, 'moq-a', 'publisher');
    await admitted(second.root, 'moq-a', 'publisher');
    // moq-a carries 8000: a third publisher dialing it, wherever it was placed, would take it to 12000.
    const third = await credential('org-a/three', { publish: true, location: LONDON });
    started(publisher(cluster, dial(third, 'moq-a')));
    // The client keeps redialing; every attempt is refused at the relay's connect callout.
    await expect.poll(() => refusals(third.root), { timeout: 30_000, interval: 250 }).toBeGreaterThan(0);
    expect((await liveSessions()).filter(session => session.node === 'moq-a').map(session => session.path)).toEqual(
      expect.arrayContaining([`/${first.root}`, `/${second.root}`])
    );
    expect((await liveSessions()).some(session => session.path === `/${third.root}`)).toBe(false);
    for (const each of running) expect(await stillRunning(each)).toBe(true);
  });

  it('passes over a relay that stops revalidating, and returns to it once it is heard from again', async () => {
    const camera = await credential('org-a/camera', { publish: true, location: LONDON });
    started(publisher(cluster, dial(camera)));
    await admitted(camera.root, 'moq-a', 'publisher');
    const relayA = cluster.containers.get('moq-a')!;
    await docker('docker', ['pause', relayA.getId()]);
    try {
      await expect.poll(() => relayState('moq-a'), { timeout: 30_000, interval: 500 }).toBe('silent');
      expect((await credential('org-a/next', { publish: true, location: LONDON })).node).toBe('moq-b');
    } finally {
      await docker('docker', ['unpause', relayA.getId()]);
    }
    // Its revalidations (its peers' sessions and its clients') resume, and it is placed on again.
    await expect.poll(() => relayState('moq-a'), { timeout: 30_000, interval: 500 }).toBe('ok');
    expect((await credential('org-a/last', { location: LONDON })).node).toBe('moq-a');
  });
});

describe('tenant records and quotas across a real cluster', () => {
  it("records what an ended session moved in its organisation's usage", async () => {
    const camera = await credential('org-a/camera', { publish: true, location: LONDON });
    const client = started(publisher(cluster, dial(camera)));
    await admitted(camera.root, 'moq-a', 'publisher');
    await new Promise(resolve => setTimeout(resolve, 1_000));
    await client.stop();
    await expect
      .poll(
        async () => {
          const result = await gatekeeper.client.usage.get.v1({ organisation: 'org-a' });
          if (result instanceof Error) throw result;
          return result.organisations[0];
        },
        { timeout: 30_000, interval: 500 }
      )
      .toMatchObject({ organisation: 'org-a', sessions: 1, bytes_received: expect.any(Number) });
    const result = await gatekeeper.client.usage.get.v1({ organisation: 'org-a' });
    if (result instanceof Error) throw result;
    const [usage] = result.organisations;
    // QUIC counts what the session moved, its setup and announcement at least.
    expect(usage!.bytes_sent + usage!.bytes_received).toBeGreaterThan(0);
    expect(usage!.minutes).toBeGreaterThan(0);
  });

  it("closes the newest live session once its organisation's quota is lowered", async () => {
    const older = await credential('org-a/older', { publish: true, location: LONDON });
    const olderClient = started(publisher(cluster, dial(older)));
    await admitted(older.root, 'moq-a', 'publisher');
    const newer = await credential('org-a/newer', { publish: true, location: AMSTERDAM });
    started(publisher(cluster, dial(newer)));
    await admitted(newer.root, 'moq-b', 'publisher');
    const set = await client.quotas.set.v1({ organisation: 'org-a', max_sessions: 1, max_monthly_bytes: null });
    if (set instanceof Error) throw set;
    // The relay asks again within 2 seconds and closes the session gatekeeper refuses; the client sees it end.
    await expect
      .poll(async () => (await liveSessions()).map(session => session.path), { timeout: 30_000, interval: 500 })
      .toEqual([`/${older.root}`]);
    // It was refused at a revalidation, which the relay answers by closing it; the older one is untouched.
    expect(refusals(newer.root, 'revalidate')).toBeGreaterThan(0);
    expect(await stillRunning(olderClient)).toBe(true);
    // And no new credential carrying media is issued for it until the quota allows.
    await expect(credential('org-a/third', { publish: true, location: LONDON })).rejects.toMatchObject({
      code: 'quota_exceeded'
    });
  });
});

describe('credentials renewed in band', () => {
  /** The relay's callouts for the root of `event`, as gatekeeper saw and answered them. */
  const calloutsOf = (root: string, event: string) =>
    gatekeeper.callouts
      .map(callout => ({ ...callout, request: JSON.parse(callout.body) }))
      .filter(callout => callout.request.event === event && callout.request.path === `/${root}`);

  it('admits a renewal attached to a running session, keeps it apart, and ends it with the session', async () => {
    const camera = await credential('org-a/camera', { publish: true, location: LONDON });
    const renewal = await credential('org-a/camera', { publish: true, location: LONDON });
    const running = started(publisher(cluster, { ...dial(camera), renewals: [renewal.token] }));
    await admitted(camera.root, 'moq-a', 'publisher');

    await expect.poll(() => calloutsOf(camera.root, 'attach').length, { timeout: 30_000 }).toBeGreaterThan(0);
    const [attach] = calloutsOf(camera.root, 'attach');
    // The relay reports the renewal in `token` while `query` keeps the connection's first credential.
    expect(attach?.request.query).toBe(`jwt=${camera.token}`);
    expect(Buffer.from(attach?.request.token.value ?? '', 'base64url').toString()).toBe(renewal.token);
    expect(attach?.status).toBe(200);
    const auth = attach?.request.auth;

    // The renewal revalidates on its own cadence, and adds no second session to the ledger.
    await expect
      .poll(() => calloutsOf(camera.root, 'revalidate').filter(callout => callout.request.auth === auth).length, {
        timeout: 30_000
      })
      .toBeGreaterThan(0);
    expect(calloutsOf(camera.root, 'revalidate').every(callout => callout.status === 200)).toBe(true);
    expect((await liveSessions()).filter(session => session.path === `/${camera.root}`)).toHaveLength(1);

    await running.stop();
    await expect.poll(() => calloutsOf(camera.root, 'end').length, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect
      .poll(async () => (await liveSessions()).some(session => session.path === `/${camera.root}`), { timeout: 30_000 })
      .toBe(false);
  });
});
