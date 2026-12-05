import { eq, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { relayNodes, relayTraffic } from '../db/schema.ts';
import type { MoqRelay } from '../env/config.ts';
import { useEnvironment } from '../env/env.ts';
import { STATS_PREFIX } from '../grants/identifiers.ts';
import { signMoqToken } from '../moq/tokens.ts';

// Reading what each relay carries, from the relay itself. A relay node publishes its traffic stats as broadcasts
// beneath `.stats`, one per organisation (`.stats/<namespace>/<organisation>/node/<node>`, packages/fleet's
// relayApp), each with a track of what it received and a track of what it sent: cumulative bytes by broadcast path.
// The scheduled run reads the latest of each over the relay's HTTP routes (`/announced`, `/fetch`) with a token of its
// own, and keeps the counters and the rates between samples (`relay_traffic`), which placement weighs sessions and
// relays by (src/placement/measured.ts, load.ts).

/**
 * The grant ID of the token gatekeeper reads stats with. It signs the token for itself, so no grant is recorded behind
 * it: the callout admits it by this ID, over HTTP only (src/relays/moq.ts).
 */
export const STATS_READER_GRANT = 'gatekeeper-stats-reader';

/** How long the reader's token lasts: one scheduled run. */
const READER_TOKEN_SECONDS = 60;

/** How long a relay has to answer one request. */
const REQUEST_TIMEOUT_MS = 5_000;

/** How long a broadcast no relay reports any more keeps its row. */
const TRAFFIC_RETENTION_MS = 24 * 60 * 60 * 1000;

/** The tracks a node's stats broadcast carries for sessions of the default tier: what it received, and what it sent. */
const RECEIVED_TRACK = 'subscriber.json';
const SENT_TRACK = 'publisher.json';

/** A track's latest group: cumulative counters by broadcast path. The relay may add counters; they're ignored. */
const CountersSchema = z.record(z.string(), z.object({ bytes: z.number().nonnegative().default(0) }));
type Counters = z.output<typeof CountersSchema>;

/** What a node has carried of one broadcast so far, in bytes. */
export interface BroadcastBytes {
  received: number;
  sent: number;
}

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

async function get(relay: MoqRelay, path: string, token: string): Promise<string> {
  const url = new URL(path, relay.url);
  url.searchParams.set('jwt', token);
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`GET /${path} on ${relay.node} failed (${String(response.status)})`);
  return response.text();
}

/**
 * What `relay` has carried of every broadcast so far: the counters of each of its own stats broadcasts, whichever
 * organisation they are for. Other nodes' stats, which a clustered relay also announces, are theirs to be read from.
 */
export async function readRelayTraffic(relay: MoqRelay): Promise<Map<string, BroadcastBytes>> {
  const token = await readerToken();
  const announced = await get(relay, `announced/${STATS_PREFIX}`, token);
  const own = announced.split('\n').filter(broadcast => broadcast.endsWith(`/node/${relay.node}`));
  const traffic = new Map<string, BroadcastBytes>();
  const counted = (path: string) => {
    const bytes = traffic.get(path) ?? { received: 0, sent: 0 };
    traffic.set(path, bytes);
    return bytes;
  };
  await Promise.all(
    own.map(async broadcast => {
      const track = async (name: string): Promise<Counters> =>
        CountersSchema.parse(JSON.parse(await get(relay, `fetch/${STATS_PREFIX}/${broadcast}/${name}`, token)));
      const [received, sent] = await Promise.all([track(RECEIVED_TRACK), track(SENT_TRACK)]);
      for (const [path, counters] of Object.entries(received)) counted(path).received += counters.bytes;
      for (const [path, counters] of Object.entries(sent)) counted(path).sent += counters.bytes;
    })
  );
  return traffic;
}

/** The rate between two readings of a counter, in kbit/s, or undefined when it went backwards: the relay restarted. */
function rate(bytes: number, before: number, seconds: number): number | undefined {
  if (bytes < before) return undefined;
  return Math.round(((bytes - before) * 8) / 1000 / seconds);
}

type TrafficRow = typeof relayTraffic.$inferSelect;

/** A broadcast's rates at a sample, in kbit/s; absent until a rate is known. */
interface Rates {
  receivedKbps: number | null;
  sentKbps: number | null;
}

/** What a broadcast's rates are measured from: its counters at an earlier moment, and the rates known then. */
interface Baseline extends Rates {
  bytesReceived: number;
  bytesSent: number;
  at: Date | null;
}

/**
 * Where a broadcast's rates are measured from: the node's last sample of it, or, for one the node had not reported
 * before, nothing at the node's last sample (`since`), which it started after.
 */
function baselineOf(before: TrafficRow | undefined, since: Date | null): Baseline {
  if (before !== undefined) return { ...before, at: before.sampledAt };
  return { bytesReceived: 0, bytesSent: 0, receivedKbps: null, sentKbps: null, at: since };
}

/** A broadcast's rates since its baseline, keeping the last known where there is nothing to go by. */
function ratesSince(baseline: Baseline, bytes: BroadcastBytes, at: Date): Rates {
  const seconds = baseline.at === null ? 0 : (at.getTime() - baseline.at.getTime()) / 1000;
  // No earlier moment to measure from: a node's first sample, or two at once.
  if (seconds <= 0) return { receivedKbps: baseline.receivedKbps, sentKbps: baseline.sentKbps };
  return {
    receivedKbps: rate(bytes.received, baseline.bytesReceived, seconds) ?? baseline.receivedKbps,
    sentKbps: rate(bytes.sent, baseline.bytesSent, seconds) ?? baseline.sentKbps
  };
}

/** What a node measures carrying: every rated broadcast, received and sent. Absent while its broadcasts are all new. */
function measuredOf(rows: Rates[]): number | null {
  const rated = rows.filter(row => row.receivedKbps !== null || row.sentKbps !== null);
  // A node carrying nothing measures nothing, which is a measure; one with only unrated broadcasts has none yet.
  if (rows.length > 0 && rated.length === 0) return null;
  return rated.reduce((sum, row) => sum + (row.receivedKbps ?? 0) + (row.sentKbps ?? 0), 0);
}

/**
 * Record a sample of what `node` has carried: each broadcast's counters, and its rates since the node's last sample of
 * it. The node's own measure is what it received and sent of everything, once any broadcast has a rate.
 */
export async function recordRelayTraffic(db: Database, node: string, traffic: Map<string, BroadcastBytes>, at: Date) {
  const known = await db.select().from(relayTraffic).where(eq(relayTraffic.node, node));
  const previous = new Map(known.map(row => [row.path, row]));
  const [sampled] = await db
    .select({ at: relayNodes.measuredAt })
    .from(relayNodes)
    .where(eq(relayNodes.node, node))
    .limit(1);
  const since = sampled?.at ?? null;
  const rows = [...traffic].map(([path, bytes]) => ({
    node,
    path,
    bytesReceived: bytes.received,
    bytesSent: bytes.sent,
    ...ratesSince(baselineOf(previous.get(path), since), bytes, at),
    sampledAt: at
  }));
  if (rows.length > 0) {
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
          sampledAt: sql`excluded.sampled_at`
        }
      });
  }
  const measuredKbps = measuredOf(rows);
  await db
    .insert(relayNodes)
    .values({ node, firstSeenAt: at, lastSeenAt: at, measuredKbps, measuredAt: at })
    .onConflictDoUpdate({ target: relayNodes.node, set: { measuredKbps, measuredAt: at, unreadSince: null } });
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
        const traffic = await readRelayTraffic(relay);
        await recordRelayTraffic(db, relay.node, traffic, new Date(environment.clock()));
      } catch (error) {
        console.warn(JSON.stringify({ event: 'relay_traffic_unread', node: relay.node, error: String(error) }));
        await recordRelayUnread(db, relay.node, new Date(environment.clock()));
      }
    })
  );
  await db.delete(relayTraffic).where(lt(relayTraffic.sampledAt, new Date(environment.clock() - TRAFFIC_RETENTION_MS)));
}
