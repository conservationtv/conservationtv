import { and, eq, gt, like, max, or } from 'drizzle-orm';
import type { Queryable as Database } from '../db/client.ts';
import { relayTraffic } from '../db/schema.ts';
import { useEnvironment } from '../env/env.ts';
import type { SessionKind } from './weights.ts';

// What a session is expected to carry, from what the relays measured of the broadcasts on its path. Each relay counts
// what it receives and sends of every broadcast, and the scheduled run samples those counters (src/relays/traffic.ts):
// a publisher on a path carries what the relays received of its broadcasts, and a viewer a copy of the same. A path
// the relays have carried nothing on lately is weighed by its kind's default (weights.ts).

/** Kinds that carry media, whose rate follows the broadcasts they carry: the others are small and fixed. */
const MEASURED_KINDS: readonly SessionKind[] = ['publisher', 'viewer'];

/** How long a broadcast's last sample still says what the next session on its path carries. */
const MEASURED_WITHIN_MS = 6 * 60 * 60 * 1000;

/** The least a measured session is weighed as, in kbit/s: one that carried next to nothing may carry more next time. */
const MEASURED_FLOOR_KBPS = 50;

/** `like` reads `%`, `_` and `\` in a path as themselves. */
const literal = (path: string) => path.replace(/[\\%_]/gu, '\\$&');

/**
 * The rate, in kbit/s, the relays last measured receiving of the broadcasts at or beneath `path` (as a session dialed
 * it, or a credential's root): each broadcast by the relay that received most of it, where it entered. Undefined for a
 * kind that is not measured, or a path with no broadcast sampled carrying anything lately.
 */
export async function measuredKbps(db: Database, path: string, kind: SessionKind): Promise<number | undefined> {
  if (!MEASURED_KINDS.includes(kind)) return undefined;
  const root = path.replace(/^\/+/u, '');
  const since = new Date(useEnvironment().clock() - MEASURED_WITHIN_MS);
  const broadcasts = await db
    .select({ kbps: max(relayTraffic.receivedKbps).mapWith(Number) })
    .from(relayTraffic)
    .where(
      and(
        or(eq(relayTraffic.path, root), like(relayTraffic.path, `${literal(root)}/%`)),
        gt(relayTraffic.sampledAt, since),
        // A broadcast the relays last sampled receiving nothing of has stopped: what it carries next is not known.
        gt(relayTraffic.receivedKbps, 0)
      )
    )
    .groupBy(relayTraffic.path);
  if (broadcasts.length === 0) return undefined;
  const total = broadcasts.reduce((sum, broadcast) => sum + (broadcast.kbps ?? 0), 0);
  return Math.max(MEASURED_FLOOR_KBPS, total);
}
