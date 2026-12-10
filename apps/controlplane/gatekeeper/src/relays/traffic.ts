import { eq, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { relayNodes, relayTraffic } from '../db/schema.ts';
import type { MoqRelay } from '../env/config.ts';
import { useEnvironment } from '../env/env.ts';
import { STATS_PREFIX } from '../grants/identifiers.ts';
import { signMoqToken } from '../moq/tokens.ts';
import { type Json, readSnapshot } from './snapshot.ts';

// Reading what each relay carries, from the relay itself. A relay node (moq-relay 0.22) publishes its stats as one
// broadcast, `.stats/node/<node>`, whose `totals.json` track is a moq-json snapshot of everything the node has received
// and sent since it started, by stats tier. The scheduled run reads it over the relay's HTTP `/fetch` route with a token
// of its own (snapshot.ts), and keeps the node's total and the rate between samples (`relay_nodes.measured_kbps`),
// which placement weighs relays by (src/placement/load.ts). Per-delivery counters (`relay_traffic`, which
// src/placement/measured.ts weighs sessions by) are not read here: each broadcast's last sample ages out.

/**
 * The grant ID of the token gatekeeper reads stats with. It signs the token for itself, so no grant is recorded behind
 * it: the callout admits it by this ID, over HTTP only, for a node's stats broadcast only (src/relays/moq.ts).
 */
export const STATS_READER_GRANT = 'gatekeeper-stats-reader';

/** How long the reader's token lasts: one scheduled run. */
const READER_TOKEN_SECONDS = 60;

/** How long a relay has to answer one read, snapshot and all. */
const REQUEST_TIMEOUT_MS = 6_000;

/** How long a broadcast no relay reports any more keeps its row. */
const TRAFFIC_RETENTION_MS = 24 * 60 * 60 * 1000;

/** The track of a node's totals, by tier. */
const TOTALS_TRACK = 'totals.json';

/**
 * What a node moved one way, cumulative for its run: `publisher` is what it sent, `subscriber` what it received. The
 * relay sends more counters, which are ignored, and leaves out one that has never moved, which is zero.
 */
const TrafficSchema = z.object({ bytes: z.number().nonnegative().default(0) });
type Traffic = z.output<typeof TrafficSchema>;
const SidesSchema = z.object({ publisher: TrafficSchema.optional(), subscriber: TrafficSchema.optional() });
type Sides = z.output<typeof SidesSchema>;

/** `totals.json`: by stats tier (`""` the default, `cluster` the relays' own links, or a tenant's). */
const TotalsSchema = z.record(z.string(), SidesSchema);
export type Totals = z.output<typeof TotalsSchema>;

async function readerToken(): Promise<string> {
  const now = Math.floor(useEnvironment().clock() / 1000);
  return signMoqToken({
    grantId: STATS_READER_GRANT,
    root: STATS_PREFIX,
    publish: [],
    subscribe: [''],
    issuedAt: now,
    expiresAt: now + READER_TOKEN_SECONDS
  });
}

/** The current value of a snapshot track of `relay`'s, folded from what `/fetch` streams of its newest group. */
async function fetchSnapshot(relay: MoqRelay, path: string, token: string): Promise<Json> {
  const url = new URL(`fetch/${path}`, relay.url);
  url.searchParams.set('jwt', token);
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok || response.body === null) {
    throw new Error(`GET /fetch/${path} on ${relay.node} failed (${String(response.status)})`);
  }
  return readSnapshot(response.body);
}

/** What `relay`'s node has carried since it started, by stats tier. */
export async function readRelayTotals(relay: MoqRelay): Promise<Totals> {
  const token = await readerToken();
  return TotalsSchema.parse(await fetchSnapshot(relay, `${STATS_PREFIX}/node/${relay.node}/${TOTALS_TRACK}`, token));
}

const bytesOf = (traffic: Traffic | undefined) => traffic?.bytes ?? 0;

/** What one tier moved both ways: what the node sent (`publisher`) and received (`subscriber`). */
const bothWays = (sides: Sides) => bytesOf(sides.publisher) + bytesOf(sides.subscriber);

/** Every byte a node has received and sent, over every tier. */
export function totalBytes(totals: Totals): number {
  return Object.values(totals).reduce((sum, tier) => sum + bothWays(tier), 0);
}

/** The rate between two readings of a counter, in kbit/s, or undefined when it went backwards: the relay restarted. */
function rate(bytes: number, before: number, seconds: number): number | undefined {
  if (bytes < before) return undefined;
  return Math.round(((bytes - before) * 8) / 1000 / seconds);
}

/** The node's last sample: its total then, when, and the rate it measured. */
interface NodeSample {
  bytes: number | null;
  at: Date | null;
  kbps: number | null;
}

/**
 * The node's rate since its last sample, in kbit/s. Absent without a total to measure from (a node's first sample);
 * the last known where there is nothing to go by (two samples at once, or a restart, whose counters start again).
 */
function measuredSince(before: NodeSample | undefined, bytes: number, at: Date): number | null {
  if (before?.bytes === null || before?.bytes === undefined || before.at === null) return null;
  const seconds = (at.getTime() - before.at.getTime()) / 1000;
  if (seconds <= 0) return before.kbps;
  return rate(bytes, before.bytes, seconds) ?? before.kbps;
}

/**
 * Record a sample of what `node` has carried: its total, received and sent over every tier, and its rate since its
 * last sample.
 */
export async function recordRelayTraffic(db: Database, node: string, bytes: number, at: Date) {
  const [before] = await db
    .select({ bytes: relayNodes.measuredBytes, at: relayNodes.measuredAt, kbps: relayNodes.measuredKbps })
    .from(relayNodes)
    .where(eq(relayNodes.node, node))
    .limit(1);
  const measuredKbps = measuredSince(before, bytes, at);
  await db
    .insert(relayNodes)
    .values({ node, firstSeenAt: at, lastSeenAt: at, measuredBytes: bytes, measuredKbps, measuredAt: at })
    .onConflictDoUpdate({
      target: relayNodes.node,
      set: { measuredBytes: bytes, measuredKbps, measuredAt: at, unreadSince: null }
    });
}

/**
 * Record that `node` could not be read: placement takes it to be down from now (load.ts), until a run reads it again.
 * Its sessions are left as they are, for the relay to end or the sweep to close.
 */
export async function recordRelayUnread(db: Database, node: string, at: Date) {
  await db
    .insert(relayNodes)
    .values({ node, firstSeenAt: at, lastSeenAt: at, unreadSince: at })
    .onConflictDoUpdate({
      target: relayNodes.node,
      set: { unreadSince: sql`coalesce(${relayNodes.unreadSince}, excluded.unread_since)` }
    });
}

/**
 * Sample every configured relay's traffic. A relay that cannot be read keeps its last sample, which placement stops
 * trusting once it is old, and is passed over from now until it is read again (load.ts): a relay that does not answer
 * here does not answer anyone. The others are sampled regardless.
 */
export async function sampleRelayTraffic(): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  await Promise.all(
    environment.variables.MOQ_RELAYS.map(async relay => {
      try {
        const totals = await readRelayTotals(relay);
        await recordRelayTraffic(db, relay.node, totalBytes(totals), new Date(environment.clock()));
      } catch (error) {
        console.warn(JSON.stringify({ event: 'relay_traffic_unread', node: relay.node, error: String(error) }));
        await recordRelayUnread(db, relay.node, new Date(environment.clock()));
      }
    })
  );
  await db.delete(relayTraffic).where(lt(relayTraffic.sampledAt, new Date(environment.clock() - TRAFFIC_RETENTION_MS)));
}
