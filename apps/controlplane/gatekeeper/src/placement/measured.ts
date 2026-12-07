import { and, eq, gt, like, max, or } from 'drizzle-orm';
import type { Queryable as Database } from '../db/client.ts';
import { relayTraffic } from '../db/schema.ts';
import { useEnvironment } from '../env/env.ts';
import type { SessionKind } from './weights.ts';

const MEASURED_KINDS: readonly SessionKind[] = ['publisher', 'viewer'];

const MEASURED_WITHIN_MS = 6 * 60 * 60 * 1000;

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
        gt(relayTraffic.receivedKbps, 0)
      )
    )
    .groupBy(relayTraffic.path);
  if (broadcasts.length === 0) return undefined;
  const total = broadcasts.reduce((sum, broadcast) => sum + (broadcast.kbps ?? 0), 0);
  return Math.max(MEASURED_FLOOR_KBPS, total);
}
