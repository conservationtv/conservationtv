import { eq } from 'drizzle-orm';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { grants, relayNodes, relayTierTraffic, relayTraffic, usage } from '../src/db/schema.ts';
import { connectTestDatabase, startWorker } from './support/harness.ts';
import { exchanged, moqGrant, relay, sessionId } from './support/relay.ts';

// The scheduled run's read of each relay's stats over its HTTP `/fetch` (src/relays/traffic.ts), against a stand-in
// relay: the node's `totals.json` into each tier's counters, the node's rate and each tenant's metered usage, and each
// live delivery's own view (`[stats] roots`) into its rates and viewers, which placement weighs the next session by.

/** What a stand-in `/fetch` answers for a broadcast: a status, and the values it streams when that is 200. */
interface FetchAnswer {
  status: number;
  /** The snapshot, then merge patches, written back to back as the relay streams a group. */
  values?: unknown[];
}

/** Each broadcast's answer, by its path as the relay decodes it; anything else is a 404. */
const answers = new Map<string, FetchAnswer>();
/** Every broadcast asked for, as decoded, with its track: `<broadcast> <track>`. */
const asked: string[] = [];

const stand: Server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://relay');
  // `/<node>/fetch/<broadcast>/<track>`: the relay percent-decodes the path, then takes its last segment as the track.
  const [, , route, ...rest] = url.pathname.split('/');
  const path = decodeURIComponent(rest.join('/'));
  const split = path.lastIndexOf('/');
  const [broadcast, track] = [path.slice(0, split), path.slice(split + 1)];
  asked.push(`${broadcast} ${track}`);
  const answer = route === 'fetch' && url.searchParams.has('jwt') ? answers.get(broadcast) : undefined;
  const { status, values = [] } = answer ?? { status: 404 };
  response.writeHead(status, { 'content-type': 'application/octet-stream' });
  response.end(status === 200 ? values.map(value => JSON.stringify(value)).join('') : undefined);
});
await new Promise<void>(resolve => stand.listen(0, '127.0.0.1', resolve));
const address = stand.address();
// eslint-disable-next-line anti-slop/no-runtime-typeof -- Node returns an address object, a Unix socket path, or null.
if (address === null || typeof address === 'string') throw new Error('The stand-in relay has no port');

const NODE = 'relay-1';
const OTHER_NODE = 'relay-2';
/** The Worker's bindings, with each of `nodes` a relay the stand-in answers for. */
const bindingsFor = (...nodes: string[]) => ({
  MOQ_RELAYS: JSON.stringify(
    nodes.map(node => ({
      node,
      url: `http://127.0.0.1:${String(address.port)}/${node}/`,
      latitude: 51.51,
      longitude: -0.13,
      capacity_kbps: 100_000
    }))
  ),
  MOQ_REVALIDATE_SECONDS: '60'
});
const BINDINGS = bindingsFor(NODE);

const databaseUrl = inject('databaseUrl');
const database = connectTestDatabase(databaseUrl);
const worker = await startWorker({ connectionString: databaseUrl, bindings: BINDINGS });
const relays = relay(worker);

beforeEach(async () => {
  await worker.restart(BINDINGS);
  await database.reset();
  answers.clear();
  asked.length = 0;
});

afterAll(async () => {
  await worker.close();
  await database.close();
  await new Promise(resolve => stand.close(resolve));
});

const statsOf = (node: string) => `.stats/node/${node}`;
const NODE_STATS = statsOf(NODE);
/** A root's view of the node, as the relay names it: the root's slashes escaped. */
const viewOf = (root: string) => `.stats/root/${root.replaceAll('/', '\\/')}/node/${NODE}`;

/** One direction's counters, as the relay sends them: only what has moved. */
const moved = (bytes: number, viewers = 0) =>
  viewers === 0 ? { bytes } : { bytes, broadcasts_started: viewers + 1, broadcasts_ended: 1 };

/** A tier's totals: what the node sent (`publisher`) and received (`subscriber`). */
const tier = (sent: number, received: number) => ({ publisher: moved(sent), subscriber: moved(received) });

/** A tier's entry in a node's totals, as the relay sends it. */
interface TierTotals extends ReturnType<typeof tier> {
  /** The tier's sessions: counts and wire bytes by name, and refusals by reason. */
  sessions?: Record<string, number | Record<string, number>>;
}

/** A node's totals the stand-in answers: the snapshot, then a patch, as the relay folds them. */
function nodeTotals(totals: Record<string, TierTotals>, node = NODE): void {
  // The last patch carries what changed since the snapshot, which only the folded value has.
  answers.set(statsOf(node), { status: 200, values: [{ '': { sessions: { requests: 1 } } }, totals] });
}

const tierRows = async () =>
  (await database.database.select().from(relayTierTraffic)).toSorted((a, b) => a.tier.localeCompare(b.tier));
const usageRows = () => database.database.select().from(usage);
const nodeRow = async () => (await database.database.select().from(relayNodes).where(eq(relayNodes.node, NODE)))[0];

describe("a node's totals", () => {
  it("keeps each tier's counters and measures the node over every tier, the relays' own links too", async () => {
    nodeTotals({
      cluster: tier(1_000, 1_000),
      'test/org-a': {
        ...tier(500, 200),
        sessions: {
          sessions_started: 3,
          sessions_ended: 1,
          wire_tx: 600,
          wire_rx: 300,
          wire_lost: 12,
          cwnd_blocked_us: 9,
          credit_stalls: 4,
          pacing_blocked_us: 80_000,
          sessions_refused: { forbidden: 2 }
        }
      }
    });
    await worker.scheduled();
    // How each tier's connections fared, each zero (or no refusals) where the relay left it out.
    const calm = { creditStalls: 0, pacingBlockedUs: 0, wireLost: 0, sessionsRefused: {} };
    expect(await tierRows()).toEqual([
      expect.objectContaining({ tier: '', bytesReceived: 0, bytesSent: 0, sessions: 0, ...calm }),
      expect.objectContaining({ tier: 'cluster', bytesReceived: 1_000, bytesSent: 1_000, ...calm }),
      expect.objectContaining({
        tier: 'test/org-a',
        bytesReceived: 200,
        bytesSent: 500,
        wireReceived: 300,
        wireSent: 600,
        sessions: 2,
        creditStalls: 4,
        pacingBlockedUs: 80_000,
        wireLost: 12,
        sessionsRefused: { forbidden: 2 }
      })
    ]);
    // A first sample has nothing to measure a rate from.
    expect(await nodeRow()).toMatchObject({ measuredBytes: 2_700, measuredKbps: null, unreadSince: null });
    nodeTotals({
      cluster: tier(2_000, 2_000),
      'test/org-a': {
        ...tier(900, 300),
        sessions: { credit_stalls: 5, sessions_refused: { forbidden: 2, expired: 1 } }
      }
    });
    await worker.scheduled();
    // Each sample replaces the last: the node's counters for its run.
    expect((await tierRows()).find(row => row.tier === 'test/org-a')).toMatchObject({
      creditStalls: 5,
      pacingBlockedUs: 0,
      sessionsRefused: { forbidden: 2, expired: 1 }
    });
    const measured = await nodeRow();
    expect(measured?.measuredBytes).toBe(5_200);
    expect(measured?.measuredKbps).toBeGreaterThan(0);
  });

  it("meters each tenant's tier from its last sample, never the default tier or the relays' own links", async () => {
    nodeTotals({ '': tier(5, 5), cluster: tier(1_000, 1_000), 'test/org-a': tier(500, 200) });
    await worker.scheduled();
    // Counted from zero: nothing of the node's run had been metered.
    expect(await usageRows()).toEqual([
      expect.objectContaining({
        namespace: 'test',
        organisation: 'org-a',
        meteredBytesSent: 500,
        meteredBytesReceived: 200,
        // Nothing reported: no session has ended.
        bytesSent: 0,
        sessions: 0
      })
    ]);
    nodeTotals({
      '': tier(10, 10),
      cluster: tier(3_000, 3_000),
      'test/org-a': tier(800, 300),
      'test/org-b': tier(7, 0)
    });
    await worker.scheduled();
    const rows = (await usageRows()).toSorted((a, b) => a.organisation.localeCompare(b.organisation));
    expect(rows).toEqual([
      expect.objectContaining({ organisation: 'org-a', meteredBytesSent: 800, meteredBytesReceived: 300 }),
      expect.objectContaining({ organisation: 'org-b', meteredBytesSent: 7, meteredBytesReceived: 0 })
    ]);
    // With a second relay, each relay's usage is recorded whole or not at all. The first one's session count is more
    // than its column holds, which fails its record after its usage was added: none of that stands, and the second
    // relay is metered regardless.
    await worker.restart(bindingsFor(NODE, OTHER_NODE));
    const orgA = async () => (await usageRows()).find(row => row.organisation === 'org-a');
    nodeTotals({
      cluster: tier(4_000, 4_000),
      'test/org-a': { ...tier(1_000, 400), sessions: { sessions_started: 3_000_000_000 } }
    });
    nodeTotals({ 'test/org-a': tier(60, 30) }, OTHER_NODE);
    await worker.scheduled();
    expect(await orgA()).toMatchObject({ meteredBytesSent: 860, meteredBytesReceived: 330 });
    // Recorded again, the first is metered from its last whole sample: once, with nothing lost.
    nodeTotals({ cluster: tier(4_000, 4_000), 'test/org-a': tier(1_100, 450) });
    await worker.scheduled();
    expect(await orgA()).toMatchObject({ meteredBytesSent: 1_160, meteredBytesReceived: 480 });
  });

  it('counts a tier whose counter went backwards, or every tier of a restarted node, again from zero', async () => {
    nodeTotals({ cluster: tier(1_000, 1_000), 'test/org-a': tier(500, 200) });
    await worker.scheduled();
    // The node restarted: its total went backwards, and each tier counts again from zero.
    nodeTotals({ cluster: tier(10, 10), 'test/org-a': tier(50, 20) });
    await worker.scheduled();
    expect(await usageRows()).toEqual([expect.objectContaining({ meteredBytesSent: 550, meteredBytesReceived: 220 })]);
    // One tier's entry was dropped and made again (its sent counter went back) while the node's total went on.
    nodeTotals({ cluster: tier(5_000, 5_000), 'test/org-a': tier(30, 25) });
    await worker.scheduled();
    expect(await usageRows()).toEqual([expect.objectContaining({ meteredBytesSent: 580, meteredBytesReceived: 225 })]);
    expect(await nodeRow()).toMatchObject({ measuredBytes: 10_055 });
  });

  it('meters a restarted tier that grew past its last sample before the run read it as all new', async () => {
    nodeTotals({ cluster: tier(1_000, 1_000), 'test/org-a': tier(50, 50), 'test/org-b': tier(40, 0) });
    await worker.scheduled();
    // Restarted: org-b has not moved since, so the relay no longer lists it; its old count is no baseline.
    nodeTotals({ cluster: tier(1, 1), 'test/org-a': tier(10, 10) });
    await worker.scheduled();
    nodeTotals({ cluster: tier(2, 2), 'test/org-a': tier(10, 10), 'test/org-b': tier(60, 0) });
    await worker.scheduled();
    const orgB = (await usageRows()).find(row => row.organisation === 'org-b');
    expect(orgB).toMatchObject({ meteredBytesSent: 100 });
  });

  it("takes a node whose totals cannot be read to be down, and leaves its tiers' counters and usage as they are", async () => {
    nodeTotals({ 'test/org-a': tier(500, 200) });
    await worker.scheduled();
    answers.set(NODE_STATS, { status: 504 });
    await worker.scheduled();
    expect((await nodeRow())?.unreadSince).toBeInstanceOf(Date);
    expect(await tierRows()).toEqual([
      expect.objectContaining({ tier: '' }),
      expect.objectContaining({ tier: 'test/org-a', bytesSent: 500 })
    ]);
    // Read again, it meters what moved while it was not read.
    nodeTotals({ 'test/org-a': tier(900, 200) });
    await worker.scheduled();
    expect(await usageRows()).toEqual([expect.objectContaining({ meteredBytesSent: 900, meteredBytesReceived: 200 })]);
    expect((await nodeRow())?.unreadSince).toBeNull();
  });

  it('hears from a relay with no sessions each time it is read, and not when it cannot be', async () => {
    const quietSince = new Date(Date.now() - 60 * 60 * 1000);
    const goQuiet = () => database.database.update(relayNodes).set({ lastSeenAt: quietSince });
    nodeTotals({ cluster: tier(1_000, 1_000) });
    await worker.scheduled();
    await goQuiet();
    await worker.scheduled();
    expect((await nodeRow())?.lastSeenAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    // Not answering, it is not heard from, and is taken to be down.
    await goQuiet();
    answers.set(NODE_STATS, { status: 504 });
    await worker.scheduled();
    expect(await nodeRow()).toMatchObject({ lastSeenAt: quietSince, unreadSince: expect.any(Date) });
    // A callback later than the read is not taken back by it.
    const calledBack = new Date(Date.now() + 60_000);
    await database.database.update(relayNodes).set({ lastSeenAt: calledBack });
    nodeTotals({ cluster: tier(2_000, 2_000) });
    await worker.scheduled();
    expect(await nodeRow()).toMatchObject({ lastSeenAt: calledBack, unreadSince: null });
  });
});

describe("each live delivery's view", () => {
  /** Connect a session of a grant for `path` (beneath the test namespace) on the node, as the relay reports it. */
  async function connect(path: string, options: Parameters<typeof moqGrant>[1] = {}) {
    const { body } = await exchanged(await worker.exchange(moqGrant(path, options)));
    const moq = body.credentials!.moq!;
    expect(await relays.connect({ node: NODE, id: sessionId(), path: `/${moq.root}`, token: moq.token })).toBe(200);
    return body.grant_id;
  }

  const trafficRows = () => database.database.select().from(relayTraffic);

  it("reads each delivery a publisher or viewer is live on, by the root's own view, with its viewers", async () => {
    await connect('org-a/d1', { publish: true });
    await connect('org-a/d1');
    await connect('org-a/d2', { kind: 'monitor' });
    nodeTotals({ 'test/org-a': tier(3_000, 600) });
    answers.set(viewOf('test/org-a/d1'), {
      status: 200,
      values: [
        { 'test/org-a': { publisher: moved(1_000, 2), subscriber: moved(400) } },
        { 'test/org-a': { subscriber: { bytes: 500 } } }
      ]
    });
    await worker.scheduled();
    // One read per live delivery (a monitor carries none), at the view's path as the relay decodes it.
    expect(asked.toSorted()).toEqual([`${NODE_STATS} totals.json`, `${viewOf('test/org-a/d1')} totals.json`]);
    expect(await trafficRows()).toEqual([
      expect.objectContaining({
        node: NODE,
        path: 'test/org-a/d1',
        bytesReceived: 500,
        bytesSent: 1_000,
        viewers: 2,
        // A delivery new to the node has no rate yet.
        receivedKbps: null,
        sentKbps: null
      })
    ]);
    // Backdate the first sample so the delta spans a realistic 10 s window rather than a few ms (which would compute a
    // rate over the relay's 100 Mbit/s hard budget on fast machines).
    await database.database.update(relayTraffic).set({ sampledAt: new Date(Date.now() - 10_000) });
    answers.set(viewOf('test/org-a/d1'), {
      status: 200,
      values: [{ 'test/org-a': { publisher: moved(900_000, 1), subscriber: moved(450_000) } }]
    });
    await worker.scheduled();
    const [row] = await trafficRows();
    expect(row).toMatchObject({ viewers: 1 });
    expect(row?.receivedKbps).toBeGreaterThan(0);
    expect(row?.sentKbps).toBeGreaterThan(0);
    // The next publisher on the delivery is weighed by what the relays measured it receiving.
    const grantId = await connect('org-a/d1', { publish: true });
    const [weighed] = await database.database
      .select({ weight: grants.moqWeightKbps })
      .from(grants)
      .where(eq(grants.id, grantId));
    expect(weighed?.weight).toBe(Math.max(50, row?.receivedKbps ?? 0));
  });

  it('skips a delivery whose view cannot be read, and still reads the node', async () => {
    await connect('org-a/d1', { publish: true });
    nodeTotals({ 'test/org-a': tier(10, 10) });
    answers.set(viewOf('test/org-a/d1'), { status: 504 });
    await worker.scheduled();
    expect(await trafficRows()).toEqual([]);
    expect(await nodeRow()).toMatchObject({ measuredBytes: 20, unreadSince: null });
  });
});
