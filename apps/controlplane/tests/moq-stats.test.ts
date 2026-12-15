import {
  CONSUMER_NAMESPACE,
  relayNodes,
  relayTierTraffic,
  relayTraffic,
  usage
} from '@conservationtv/gatekeeper/testing';
import { spawn, type ChildProcess } from 'node:child_process';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Dial, fetchFrame, type MoqClient, publisher, viewer } from './support/clients.ts';
import { type GatekeeperServer, type GrantV2, startGatekeeper } from './support/gatekeeper.ts';
import { type StartedMoqCluster, startMoqCluster } from './support/relays.ts';

// A real relay's stats, as gatekeeper meters them and a stats capability reads them: fleet's production TOML
// (`[stats] roots`, organisation buckets), a real publisher sending H.264 to a real viewer through it, and gatekeeper's
// scheduled run reading the node's totals and the delivery's own view over the relay's HTTPS `/fetch` (through the
// host's forwarder: `publicRelays`). Needs ffmpeg on the host for the publisher's media.

const NODE = 'stats-a';
const gatekeeper: GatekeeperServer = await startGatekeeper(
  { MOQ_REVALIDATE_SECONDS: '5' },
  {
    internalNodes: [NODE],
    publicRelays: [{ node: NODE, latitude: 51.5, longitude: -0.1, capacity_kbps: 100_000 }]
  }
);
const cluster: StartedMoqCluster = await startMoqCluster(gatekeeper, [NODE]);
const clients: MoqClient[] = [];
const sources: ChildProcess[] = [];

afterAll(async () => {
  await cluster.stop();
  await gatekeeper.stop();
});

beforeEach(async () => {
  await gatekeeper.reset();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map(each => each.stop()));
  for (const source of sources.splice(0)) source.kill();
});

const ORGANISATION = `${CONSUMER_NAMESPACE}/org-a`;

/** The MoQ capability a test credential asks for, less its root. */
type Ask = Omit<GrantV2['requested_capabilities']['moq'] & object, 'root'>;

/** A credential for `path` beneath the consumer's namespace, on the relay. */
async function credential(path: string, ask: Ask): Promise<Dial> {
  const { credentials } = await gatekeeper.exchangeLatest({
    subject: 'app:stats-test',
    requested_capabilities: { moq: { ...ask, root: path } },
    expires_in: 300
  });
  if (credentials.moq === undefined) throw new Error('No MoQ credential was issued');
  return { node: NODE, root: credentials.moq.root, token: credentials.moq.token };
}

/** Annex B H.264 at its real rate, as a camera sends it: a test pattern, for as long as the test runs. */
function media(): ChildProcess {
  const source = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-re',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x240:rate=15',
      '-t',
      '120',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-g',
      '15',
      '-bsf:v',
      'h264_mp4toannexb',
      '-f',
      'h264',
      '-'
    ],
    // Its complaint when the publisher stops reading is expected.
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  sources.push(source);
  return source;
}

let deliveries = 0;

/**
 * A delivery of its own (a viewer of an earlier test's could find that one's broadcast still lingering, and end with
 * it): a publisher sending media, and once it is announced, a viewer, both running until the test ends. Its name
 * beneath the organisation.
 */
async function deliveryWithAViewer(): Promise<string> {
  deliveries += 1;
  const delivery = `d${String(deliveries)}`;
  const camera = await credential(`org-a/${delivery}`, { publish: [''], subscribe: [] });
  const source = media();
  if (source.stdout === null) throw new Error('ffmpeg has no stdout');
  clients.push(publisher(cluster, camera, source.stdout));
  await new Promise(resolve => setTimeout(resolve, 2_000));
  const watching = await credential(`org-a/${delivery}`, { publish: [], subscribe: [''] });
  clients.push(viewer(cluster, watching));
  return delivery;
}

const database = () => gatekeeper.database.database;

/** The tenant's tier on the node, as the last run kept it. */
async function tenantTier() {
  const rows = await database().select().from(relayTierTraffic).where(eq(relayTierTraffic.node, NODE));
  return rows.find(row => row.tier === ORGANISATION);
}

/** A delivery's traffic on the node, as the last run kept it. */
async function deliveryTraffic(delivery: string) {
  const rows = await database()
    .select()
    .from(relayTraffic)
    .where(eq(relayTraffic.path, `${ORGANISATION}/${delivery}`));
  return rows[0];
}

/** Run gatekeeper's scheduled read until `check` holds, or fail after `timeout`. */
async function sampledUntil<T>(read: () => Promise<T>, check: (value: T) => boolean, timeout = 45_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    await gatekeeper.scheduled();
    const value = await read();
    if (check(value)) return value;
    if (Date.now() > deadline) throw new Error(`Not sampled in time: ${JSON.stringify(value)}`);
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
}

describe("gatekeeper's metering of a real relay", () => {
  it(
    "keeps the tenant's tier, meters its usage, and measures the node from totals.json",
    { timeout: 120_000 },
    async () => {
      // A delivery's media counted in its tenant's tier both ways, metered for the tenant, and the node measured: each
      // read again until the relay has counted enough, then checked.
      await deliveryWithAViewer();
      // The publisher's media reaches the relay (received) and goes on to the viewer (sent).
      const tier = await sampledUntil(
        tenantTier,
        // Counted both ways, past the media's first seconds: a tier not yet listed has counted nothing.
        row => (row?.bytesReceived ?? 0) > 10_000 && (row?.bytesSent ?? 0) > 10_000
      );
      // The publisher and the viewer at least, and what they moved on the wire, framing and all.
      expect(tier!.sessions).toBeGreaterThanOrEqual(2);
      expect(tier!.wireReceived).toBeGreaterThan(0);
      expect(tier!.wireSent).toBeGreaterThan(0);
      // Metered usage is what the tier moved, counted from the node's first sample.
      const [month] = await database().select().from(usage);
      expect(month).toMatchObject({ namespace: CONSUMER_NAMESPACE, organisation: 'org-a' });
      expect(month!.meteredBytesReceived).toBeGreaterThan(0);
      expect(month!.meteredBytesSent).toBeGreaterThan(0);
      // Gatekeeper's own reads count in the default tier, which is metered against no one.
      const tiers = await database().select({ tier: relayTierTraffic.tier }).from(relayTierTraffic);
      expect(tiers.map(row => row.tier)).toContain('');
      // A second sample gives the node a rate, and it is read.
      const [node] = await sampledUntil(
        () => database().select().from(relayNodes).where(eq(relayNodes.node, NODE)),
        rows => (rows[0]?.measuredKbps ?? 0) > 0
      );
      expect(node).toMatchObject({ unreadSince: null });
      // Metering adds what moved since, never the whole count again.
      const after = await sampledUntil(
        () => database().select().from(usage),
        rows => (rows[0]?.meteredBytesReceived ?? 0) > month!.meteredBytesReceived
      );
      const current = await tenantTier();
      expect(after[0]!.meteredBytesReceived).toBeLessThanOrEqual(current!.bytesReceived);
    }
  );

  it("reads the live delivery's own view: its rates and its viewer", { timeout: 120_000 }, async () => {
    // Read until the delivery has rates both ways, which takes two samples of it carrying media.
    const delivery = await deliveryWithAViewer();
    const traffic = await sampledUntil(
      () => deliveryTraffic(delivery),
      // Rated both ways: a delivery not yet sampled, or sampled once, has no rates.
      row => (row?.receivedKbps ?? 0) > 0 && (row?.sentKbps ?? 0) > 0
    );
    expect(traffic).toMatchObject({ node: NODE, viewers: 1 });
    expect(traffic!.bytesReceived).toBeGreaterThan(0);
  });
});

describe('a stats capability', () => {
  it(
    "reads its organisation's stats beneath its root over MoQ, each delivery a child",
    { timeout: 120_000 },
    async () => {
      const delivery = await deliveryWithAViewer();
      const stats = await credential('org-a', { publish: [], subscribe: [''], stats: true });
      expect(stats.root).toBe(ORGANISATION);
      await expect
        .poll(
          async () => {
            const frame = await fetchFrame(cluster, stats, `.stats/node/${NODE}`, 'prefix.json');
            return JSON.parse(frame.toString());
          },
          { timeout: 60_000, interval: 2_000 }
        )
        .toMatchObject({ [ORGANISATION]: { children: { [delivery]: { subscriber: { bytes: expect.any(Number) } } } } });
    }
  );
});
