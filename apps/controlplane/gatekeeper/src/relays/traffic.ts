import { and, eq, inArray, lt, ne, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Queryable } from '../db/client.ts';
import { moqSessions, relayNodes, relayTierTraffic, relayTraffic, usage } from '../db/schema.ts';
import type { MoqRelay } from '../env/config.ts';
import { useEnvironment } from '../env/env.ts';
import { isLive } from '../ledger/sessions.ts';
import { moment } from '../placement/load.ts';
import { signMoqToken } from '../moq/tokens.ts';
import { COUNTED_KINDS } from '../placement/weights.ts';
import { periodOf, tenantOfTier } from '../tenants/tenant.ts';
import { type Json, readSnapshot } from './snapshot.ts';

// Reading what each relay carries, from the relay itself. A relay node (moq-relay 0.22) publishes its stats as one
// broadcast, `.stats/node/<node>`, whose `totals.json` track is a moq-json snapshot of everything the node has received
// and sent since it started, by stats tier: each tenant's (`<namespace>/<organisation>`, as gatekeeper's grants name
// it), the relays' own links (`cluster`) and the default (`""`). With `[stats] roots` on, it also publishes each root's
// own view, `.stats/root/<root, its slashes escaped>/node/<node>`, while it serves a session scoped to that root: the
// same `totals.json`, of that root's traffic alone. The scheduled run reads both over the relay's HTTP `/fetch` route
// with a token of its own (snapshot.ts):
//
// - The node's totals give the node's rate (`relay_nodes.measured_kbps`), which placement weighs relays by
//   (src/placement/load.ts); each tier's counters (`relay_tier_traffic`), with how its connections fared (credit
//   stalls, pacing, wire loss) and the sessions it refused, by reason; and each tenant's metered usage, the
//   difference from its last sample added to the month's `usage`.
// - Each live delivery's view (the root its sessions dialed) gives that delivery's rates and viewers on the node
//   (`relay_traffic`), which src/placement/measured.ts weighs the next session on its path by.

/**
 * The grant ID of the token gatekeeper reads stats with. It signs the token for itself, so no grant is recorded behind
 * it: the callout admits it by this ID, over HTTP only, for a node's stats broadcast only (src/relays/moq.ts).
 */
export const STATS_READER_GRANT = 'gatekeeper-stats-reader';

/** Where the relays publish their stats: the root of every stats broadcast, which the reader's token is rooted at. */
const STATS_PREFIX = '.stats';

/** How long the reader's token lasts: one scheduled run. */
const READER_TOKEN_SECONDS = 60;

/** How long a relay has to answer one read, snapshot and all. */
const REQUEST_TIMEOUT_MS = 6_000;

/**
 * How many reads a run has open at once, over every relay: a Worker holds only a few connections at a time, and
 * queues the rest, whose timeouts would run while they wait.
 */
const READ_CONCURRENCY = 5;

/** How many deliveries' views a run reads per node, those it read longest ago first, so the rest are read next. */
const ROOTS_PER_NODE = 16;

/** How long a broadcast no relay reports any more keeps its row. */
const TRAFFIC_RETENTION_MS = 24 * 60 * 60 * 1000;

/** The track of a node's totals, by tier. */
const TOTALS_TRACK = 'totals.json';

/**
 * What a node moved one way, cumulative for its run: `publisher` is what it sent, `subscriber` what it received. The
 * relay sends more counters, which are ignored, and leaves out one that has never moved, which is zero.
 */
const TrafficSchema = z.object({
  bytes: z.number().nonnegative().default(0),
  broadcasts_started: z.number().nonnegative().default(0),
  broadcasts_ended: z.number().nonnegative().default(0)
});
type Traffic = z.output<typeof TrafficSchema>;

/**
 * A tier's sessions: how many started and ended, and were refused before admission by reason; what they moved on the
 * wire and lost there; and how often their connections were held back, by the peer's credit and by the pacer. Each
 * left out while it is zero.
 */
const PresenceSchema = z.object({
  sessions_started: z.number().nonnegative().default(0),
  sessions_ended: z.number().nonnegative().default(0),
  sessions_refused: z.record(z.string(), z.number().nonnegative()).default({}),
  wire_tx: z.number().nonnegative().default(0),
  wire_rx: z.number().nonnegative().default(0),
  wire_lost: z.number().nonnegative().default(0),
  credit_stalls: z.number().nonnegative().default(0),
  pacing_blocked_us: z.number().nonnegative().default(0)
});
type Presence = z.output<typeof PresenceSchema>;

const TierSchema = z.object({
  publisher: TrafficSchema.optional(),
  subscriber: TrafficSchema.optional(),
  sessions: PresenceSchema.optional()
});
type Tier = z.output<typeof TierSchema>;

/** `totals.json`: by stats tier (`""` the default, `cluster` the relays' own links, or a tenant's). */
export const TotalsSchema = z.record(z.string(), TierSchema);
export type Totals = z.output<typeof TotalsSchema>;

/** What a node has carried for one stats tier, cumulative for its run. */
export interface TierSample {
  tier: string;
  bytesReceived: number;
  bytesSent: number;
  wireReceived: number;
  wireSent: number;
  sessions: number;
  creditStalls: number;
  pacingBlockedUs: number;
  wireLost: number;
  /** By reason, only those with any. */
  sessionsRefused: Record<string, number>;
}

/** What a node has carried of one root, cumulative for as long as it has served the root, and its viewers now. */
export interface RootSample {
  /** The root, without a leading slash. */
  path: string;
  bytesReceived: number;
  bytesSent: number;
  viewers: number;
}

/** One read of a node: its tiers, and the live roots whose views could be read. */
export interface NodeSample {
  tiers: TierSample[];
  roots: RootSample[];
}

const bytesOf = (traffic: Traffic | undefined) => traffic?.bytes ?? 0;

/** How many subscriptions a node sends broadcasts to: those started, less those ended. */
const sending = (sent: Traffic | undefined) =>
  sent === undefined ? 0 : sent.broadcasts_started - sent.broadcasts_ended;

/** A tier's counters as the node's totals hold them. */
export function tierSample(tier: string, totals: Tier): TierSample {
  // A tier the relay counted no sessions in has every session counter at zero.
  const sessions: Presence = totals.sessions ?? PresenceSchema.parse({});
  return {
    tier,
    bytesReceived: bytesOf(totals.subscriber),
    bytesSent: bytesOf(totals.publisher),
    wireReceived: sessions.wire_rx,
    wireSent: sessions.wire_tx,
    sessions: Math.max(0, sessions.sessions_started - sessions.sessions_ended),
    creditStalls: sessions.credit_stalls,
    pacingBlockedUs: sessions.pacing_blocked_us,
    wireLost: sessions.wire_lost,
    sessionsRefused: Object.fromEntries(Object.entries(sessions.sessions_refused).filter(([, count]) => count > 0))
  };
}

/** Each tier of a node's totals. */
export const tierSamples = (totals: Totals): TierSample[] =>
  Object.entries(totals).map(([tier, counters]) => tierSample(tier, counters));

/**
 * A root's counters, from its view's totals summed over every tier it was counted in: what the node received of it,
 * what it sent, and how many subscriptions it sends the root's broadcasts to (its `publisher` side's broadcasts, started
 * less ended).
 */
export function rootSample(path: string, totals: Totals): RootSample {
  const sample: RootSample = { path, bytesReceived: 0, bytesSent: 0, viewers: 0 };
  for (const tier of Object.values(totals)) {
    sample.bytesReceived += bytesOf(tier.subscriber);
    sample.bytesSent += bytesOf(tier.publisher);
    sample.viewers += sending(tier.publisher);
  }
  sample.viewers = Math.max(0, sample.viewers);
  return sample;
}

/** Every byte a node has received and sent, over every tier: relay-to-relay links too, which load it all the same. */
export const totalBytes = (tiers: TierSample[]): number =>
  tiers.reduce((sum, tier) => sum + tier.bytesReceived + tier.bytesSent, 0);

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

/** Runs tasks with at most `concurrency` running at once, in the order they were asked for. */
function limiter(concurrency: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running >= concurrency) await new Promise<void>(resolve => waiting.push(resolve));
    running += 1;
    try {
      return await task();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}
type Limit = ReturnType<typeof limiter>;

/** What reads one relay in a run: its token, and the run's limit on reads open at once. */
interface Reader {
  relay: MoqRelay;
  token: string;
  limit: Limit;
}

/** The current value of a snapshot track of the relay's, folded from what `/fetch` streams of its newest group. */
function fetchSnapshot(reader: Reader, broadcast: string, track: string): Promise<Json> {
  return reader.limit(async () => {
    const path = `${broadcast}/${track}`;
    const url = new URL(`fetch/${path}`, reader.relay.url);
    url.searchParams.set('jwt', reader.token);
    const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok || response.body === null) {
      await response.body?.cancel();
      throw new Error(`GET /fetch/${path} on ${reader.relay.node} failed (${String(response.status)})`);
    }
    return readSnapshot(response.body);
  });
}

/**
 * A root's view of a node's stats broadcast, as `[stats] roots` publishes it: the root's slashes escaped, so the view
 * is one segment beneath `.stats/root`, and percent-encoded, so the escapes reach the relay as written.
 */
export const rootViewOf = (root: string, node: string) =>
  `${STATS_PREFIX}/root/${encodeURIComponent(root.replaceAll('/', '\\/'))}/node/${node}`;

/** What the reader's node has carried since it started, by stats tier. */
async function readNodeTotals(reader: Reader): Promise<Totals> {
  const broadcast = `${STATS_PREFIX}/node/${reader.relay.node}`;
  return TotalsSchema.parse(await fetchSnapshot(reader, broadcast, TOTALS_TRACK));
}

/** What the reader's node has carried of `root`, from the root's own view, by stats tier. */
async function readRootTotals(reader: Reader, root: string): Promise<Totals> {
  return TotalsSchema.parse(await fetchSnapshot(reader, rootViewOf(root, reader.relay.node), TOTALS_TRACK));
}

/**
 * The roots the node is serving deliveries on, as the ledger has its live publisher and viewer sessions: the paths
 * they dialed, which the relay scopes them to. Those read longest ago come first, and only so many, so a node carrying
 * more is read a share at a time.
 */
async function liveRoots(db: Queryable, node: string): Promise<string[]> {
  const root = sql<string>`trim(both '/' from ${moqSessions.path})`;
  const rows = await db
    .selectDistinctOn([root], { root, sampledAt: relayTraffic.sampledAt })
    .from(moqSessions)
    .leftJoin(relayTraffic, and(eq(relayTraffic.node, moqSessions.node), eq(relayTraffic.path, root)))
    .where(
      and(
        eq(moqSessions.node, node),
        isLive(moment()),
        inArray(moqSessions.kind, [...COUNTED_KINDS]),
        ne(moqSessions.transport, 'http')
      )
    )
    .orderBy(root);
  // Roots never read (no row yet) sort first, as if read at the epoch.
  const readAt = (row: (typeof rows)[number]) => row.sampledAt?.getTime() ?? 0;
  return rows
    .filter(row => row.root !== '')
    .toSorted((a, b) => readAt(a) - readAt(b))
    .slice(0, ROOTS_PER_NODE)
    .map(row => row.root);
}

/**
 * Read the reader's node: its totals, which must be read, and each live root's view, which is skipped (and logged) when
 * it cannot be: a root the relay no longer serves has no view.
 */
async function readNode(db: Queryable, reader: Reader): Promise<NodeSample> {
  const [totals, roots] = await Promise.all([readNodeTotals(reader), liveRoots(db, reader.relay.node)]);
  const read = await Promise.all(
    roots.map(async root => {
      try {
        return rootSample(root, await readRootTotals(reader, root));
      } catch (error) {
        const event = { event: 'relay_root_traffic_unread', node: reader.relay.node, root, error: String(error) };
        console.warn(JSON.stringify(event));
        return undefined;
      }
    })
  );
  return { tiers: tierSamples(totals), roots: read.filter(sample => sample !== undefined) };
}

/** The rate between two readings of a counter, in kbit/s, or undefined when it went backwards: it started again. */
function rate(bytes: number, before: number, seconds: number): number | undefined {
  if (bytes < before) return undefined;
  return Math.round(((bytes - before) * 8) / 1000 / seconds);
}

/** What a counter moved since its last reading: all of it when it started again (it went backwards) or is new. */
const movedSince = (bytes: number, before: number | undefined) =>
  before === undefined || bytes < before ? bytes : bytes - before;

/** A node's last sample: its total then, when, and the rate it measured. */
interface NodeBaseline {
  bytes: number | null;
  at: Date | null;
  kbps: number | null;
}

/** Seconds between a baseline and now, or zero without one (a first sample, or two at once). */
const secondsSince = (before: Date | null | undefined, at: Date) =>
  before === null || before === undefined ? 0 : Math.max(0, (at.getTime() - before.getTime()) / 1000);

/**
 * The node's rate since its last sample, in kbit/s. Absent without a total to measure from (a node's first sample);
 * the last known where there is nothing to go by (two samples at once, or a restart, whose counters start again).
 */
function measuredSince(before: NodeBaseline | undefined, bytes: number, at: Date): number | null {
  if (before?.bytes === null || before?.bytes === undefined) return null;
  const seconds = secondsSince(before.at, at);
  if (seconds === 0) return before.kbps;
  return rate(bytes, before.bytes, seconds) ?? before.kbps;
}

/** Add what a tenant was metered moving to its month's usage, as `recordEnd()` adds what a session reported. */
async function meter(db: Queryable, tier: string, sent: number, received: number, at: Date): Promise<void> {
  const tenant = tenantOfTier(tier);
  if (tenant === undefined || (sent === 0 && received === 0)) return;
  await db
    .insert(usage)
    .values({ ...tenant, period: periodOf(at), meteredBytesSent: sent, meteredBytesReceived: received })
    .onConflictDoUpdate({
      target: [usage.namespace, usage.organisation, usage.period],
      set: {
        meteredBytesSent: sql`${usage.meteredBytesSent} + excluded.metered_bytes_sent`,
        meteredBytesReceived: sql`${usage.meteredBytesReceived} + excluded.metered_bytes_received`
      }
    });
}

/**
 * Record each tier's counters, and meter each tenant's tier: what it moved since the node's last sample of it, added
 * to the month the sample is in. A tier whose counter went backwards, or any tier of a node that restarted (its total
 * went backwards), counts again from zero, so what it moved since is all of it. The default tier and the relays' own
 * links are no tenant's, and are not metered.
 */
async function recordTiers(db: Queryable, node: string, tiers: TierSample[], restarted: boolean, at: Date) {
  // A restarted node counts each tier from zero, so one it has not counted since is no baseline for when it does.
  if (restarted) {
    const current = tiers.map(sample => sample.tier);
    await db
      .delete(relayTierTraffic)
      .where(
        and(
          eq(relayTierTraffic.node, node),
          current.length > 0 ? notInArray(relayTierTraffic.tier, current) : undefined
        )
      );
  }
  if (tiers.length === 0) return;
  const known = await db.select().from(relayTierTraffic).where(eq(relayTierTraffic.node, node));
  const previous = new Map(known.map(row => [row.tier, row]));
  for (const sample of tiers) {
    const before = restarted ? undefined : previous.get(sample.tier);
    const sent = movedSince(sample.bytesSent, before?.bytesSent);
    const received = movedSince(sample.bytesReceived, before?.bytesReceived);
    await meter(db, sample.tier, sent, received, at);
  }
  await db
    .insert(relayTierTraffic)
    .values(tiers.map(sample => ({ node, ...sample, sampledAt: at })))
    .onConflictDoUpdate({
      target: [relayTierTraffic.node, relayTierTraffic.tier],
      set: {
        bytesReceived: sql`excluded.bytes_received`,
        bytesSent: sql`excluded.bytes_sent`,
        wireReceived: sql`excluded.wire_received`,
        wireSent: sql`excluded.wire_sent`,
        sessions: sql`excluded.sessions`,
        creditStalls: sql`excluded.credit_stalls`,
        pacingBlockedUs: sql`excluded.pacing_blocked_us`,
        wireLost: sql`excluded.wire_lost`,
        sessionsRefused: sql`excluded.sessions_refused`,
        sampledAt: sql`excluded.sampled_at`
      }
    });
}

type TrafficRow = typeof relayTraffic.$inferSelect;

/**
 * A root's rates since the node's last sample of it, in kbit/s. A root new to the node has none yet: its view counts
 * from whenever the relay started serving it, which a first reading cannot tell. One whose counters went backwards (its
 * view was dropped and made again) keeps the last known.
 */
function rootRates(before: TrafficRow | undefined, sample: RootSample, at: Date) {
  // Without an earlier reading to measure from, whatever rates were known stand; with one, a counter that went
  // backwards keeps its last known rate too.
  if (before === undefined) return { receivedKbps: null, sentKbps: null };
  const seconds = secondsSince(before.sampledAt, at);
  if (seconds === 0) return { receivedKbps: before.receivedKbps, sentKbps: before.sentKbps };
  return {
    receivedKbps: rate(sample.bytesReceived, before.bytesReceived, seconds) ?? before.receivedKbps,
    sentKbps: rate(sample.bytesSent, before.bytesSent, seconds) ?? before.sentKbps
  };
}

/** Record each live root's counters, rates and viewers on the node. */
async function recordRoots(db: Queryable, node: string, roots: RootSample[], at: Date) {
  if (roots.length === 0) return;
  const paths = roots.map(root => root.path);
  const known = await db
    .select()
    .from(relayTraffic)
    .where(and(eq(relayTraffic.node, node), inArray(relayTraffic.path, paths)));
  const previous = new Map(known.map(row => [row.path, row]));
  const rows = roots.map(sample => ({
    node,
    ...sample,
    ...rootRates(previous.get(sample.path), sample, at),
    sampledAt: at
  }));
  await db
    .insert(relayTraffic)
    .values(rows)
    .onConflictDoUpdate({
      target: [relayTraffic.node, relayTraffic.path],
      set: {
        bytesReceived: sql`excluded.bytes_received`,
        bytesSent: sql`excluded.bytes_sent`,
        receivedKbps: sql`excluded.received_kbps`,
        sentKbps: sql`excluded.sent_kbps`,
        viewers: sql`excluded.viewers`,
        sampledAt: sql`excluded.sampled_at`
      }
    });
}

/** Whether a sample read at `at` is older than the node's last: read before it, recorded after. */
const isStale = (before: NodeBaseline | undefined, at: Date) =>
  before?.at !== null && before?.at !== undefined && at <= before.at;

/** Whether the node's total went backwards since its last sample: it restarted, and every tier counts from zero. */
const hasRestarted = (before: NodeBaseline | undefined, bytes: number) =>
  before?.bytes !== null && before?.bytes !== undefined && bytes < before.bytes;

/**
 * Record a sample of what `node` has carried, read at `at`: its total over every tier and its rate since its last
 * sample, each tier's counters and each tenant's metered usage since then, and each live root's counters, rates and
 * viewers. One transaction, holding the node's row, so a tier's usage is never metered twice from the same baseline; a
 * sample read before the node's last one (two runs at once, the earlier finishing last) is stale, and left out.
 *
 * A relay that was read called gatekeeper to admit the read, so it was heard from then: `end`s of these reads are not
 * recorded (moq.ts), and a relay with no sessions says nothing else. A later callback's time is kept.
 */
export async function recordRelayTraffic(db: Database, node: string, sample: NodeSample, at: Date) {
  const bytes = totalBytes(sample.tiers);
  await db.transaction(async tx => {
    const [before] = await tx
      .select({ bytes: relayNodes.measuredBytes, at: relayNodes.measuredAt, kbps: relayNodes.measuredKbps })
      .from(relayNodes)
      .where(eq(relayNodes.node, node))
      .limit(1)
      .for('update');
    if (isStale(before, at)) return;
    const restarted = hasRestarted(before, bytes);
    const measuredKbps = measuredSince(before, bytes, at);
    await tx
      .insert(relayNodes)
      .values({ node, firstSeenAt: at, lastSeenAt: at, measuredBytes: bytes, measuredKbps, measuredAt: at })
      .onConflictDoUpdate({
        target: relayNodes.node,
        set: {
          lastSeenAt: sql`greatest(${relayNodes.lastSeenAt}, excluded.last_seen_at)`,
          measuredBytes: bytes,
          measuredKbps,
          measuredAt: at,
          unreadSince: null
        }
      });
    await recordTiers(tx, node, sample.tiers, restarted, at);
    await recordRoots(tx, node, sample.roots, at);
  });
}

/**
 * Record that `node` could not be read: placement takes it to be down from now (load.ts), until a run reads it again.
 * Its sessions are left as they are: they stop being live once they stop revalidating.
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

/** Record what a run read of `node` at `at`: its sample, or that it could not be read. */
async function recordRead(db: Database, node: string, sample: NodeSample | undefined, at: Date) {
  if (sample === undefined) await recordRelayUnread(db, node, at);
  else await recordRelayTraffic(db, node, sample, at);
}

/**
 * Sample every configured relay's traffic. A relay whose totals cannot be read keeps its last sample, which placement
 * stops trusting once it is old, and is passed over from now until it is read again (load.ts): a relay that does not
 * answer here does not answer anyone. The others are sampled regardless.
 *
 * The relays are read at once, then recorded one after another: a run has one connection, and transactions that overlap
 * on it commit or roll back parts of each other. Nothing else may use the connection meanwhile (`maintain()`). A relay
 * that cannot be recorded is left as it was, and metered from its last sample by the next run.
 */
export async function sampleRelayTraffic(): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  const token = await readerToken();
  const limit = limiter(READ_CONCURRENCY);
  const reads = await Promise.all(
    environment.variables.MOQ_RELAYS.map(async relay => {
      const sample = await readNode(db, { relay, token, limit }).catch((error: Error) => {
        console.warn(JSON.stringify({ event: 'relay_traffic_unread', node: relay.node, error: String(error) }));
        return undefined;
      });
      // When this relay was read, not when its turn to be recorded comes: rates are measured between these times.
      const at = new Date(environment.clock());
      return { node: relay.node, sample, at };
    })
  );
  for (const { node, sample, at } of reads) {
    try {
      await recordRead(db, node, sample, at);
    } catch (error) {
      // Drizzle's error names the query that failed; Postgres's reason is its cause.
      const cause = error instanceof Error ? String(error.cause ?? '') : '';
      console.error(JSON.stringify({ event: 'relay_traffic_unrecorded', node, error: String(error), cause }));
    }
  }
  await db.delete(relayTraffic).where(lt(relayTraffic.sampledAt, new Date(environment.clock() - TRAFFIC_RETENTION_MS)));
}
