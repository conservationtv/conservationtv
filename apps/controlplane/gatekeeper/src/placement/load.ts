import { and, eq, gt, gte, isNotNull, isNull, like, lt, ne, or, sql, sum } from 'drizzle-orm';
import type { Queryable as Database } from '../db/client.ts';
import { grants, moqSessions, relayNodes } from '../db/schema.ts';
import { useEnvironment } from '../env/env.ts';

/** The instants a decision is made against: now, and the oldest revalidation that still counts as live. */
export interface Moment {
  now: Date;
  /** A session last seen before this has stopped revalidating: it no longer counts, and its relay may be silent. */
  freshSince: Date;
}

export function moment(): Moment {
  const environment = useEnvironment();
  const now = environment.clock();
  return { now: new Date(now), freshSince: new Date(now - environment.variables.MOQ_SILENCE_SECONDS * 1000) };
}

/**
 * Each relay node's expected load, in kbit/s: the weights of its live sessions (open and still revalidating) and of
 * the credentials placed on it whose sessions have not connected yet. `excludeGrant` leaves one grant's reservation
 * out, for a session of that grant being admitted, which replaces it.
 */
export async function relayLoads(db: Database, at: Moment, excludeGrant?: string): Promise<Map<string, number>> {
  const sessions = await db
    .select({ node: moqSessions.node, load: sum(moqSessions.weightKbps).mapWith(Number) })
    .from(moqSessions)
    .where(and(isNull(moqSessions.endedAt), gte(moqSessions.lastSeenAt, at.freshSince)))
    .groupBy(moqSessions.node);
  const reserved = await db
    .select({ node: grants.moqNode, load: sum(grants.moqWeightKbps).mapWith(Number) })
    .from(grants)
    .where(
      and(
        isNotNull(grants.moqNode),
        gt(grants.moqReservedUntil, at.now),
        isNull(grants.revokedAt),
        excludeGrant === undefined ? undefined : ne(grants.id, excludeGrant)
      )
    )
    .groupBy(grants.moqNode);
  const loads = new Map<string, number>();
  for (const { node, load } of [...sessions, ...reserved]) {
    if (node !== null) loads.set(node, (loads.get(node) ?? 0) + (load ?? 0));
  }
  return loads;
}

/**
 * Relay nodes whose sessions have stopped revalidating: marked silent by the sweep, or with a live-looking session
 * that has gone quiet while nothing else has been heard from the node since. A relay with no sessions is never
 * silent: there is nothing it should have said.
 */
export async function silentNodes(db: Database, at: Moment): Promise<Set<string>> {
  const quiet = db
    .select({ one: sql`1` })
    .from(moqSessions)
    .where(
      and(eq(moqSessions.node, relayNodes.node), isNull(moqSessions.endedAt), lt(moqSessions.lastSeenAt, at.freshSince))
    );
  const rows = await db
    .select({ node: relayNodes.node })
    .from(relayNodes)
    .where(
      or(isNotNull(relayNodes.silentSince), and(lt(relayNodes.lastSeenAt, at.freshSince), sql`exists (${quiet})`))
    );
  return new Set(rows.map(row => row.node));
}

/**
 * The nodes carrying a live publisher, or a placed publisher credential, for a path the viewer's root covers or is
 * covered by: where the viewer's broadcast already is. Read within the root's tenant (`namespace/organisation/`).
 */
export async function publisherNodes(
  db: Database,
  at: Moment,
  root: string,
  tenantPrefix: string
): Promise<Set<string>> {
  const covers = (path: string) => {
    const published = path.replace(/^\/+/u, '');
    return published === root || root.startsWith(`${published}/`) || published.startsWith(`${root}/`);
  };
  const sessions = await db
    .select({ node: moqSessions.node, path: moqSessions.path })
    .from(moqSessions)
    .where(
      and(
        isNull(moqSessions.endedAt),
        gte(moqSessions.lastSeenAt, at.freshSince),
        eq(moqSessions.kind, 'publisher'),
        like(moqSessions.path, `/${tenantPrefix}%`)
      )
    );
  const placed = await db
    .select({ node: grants.moqNode, path: grants.moqRoot })
    .from(grants)
    .where(
      and(
        gt(grants.moqReservedUntil, at.now),
        isNull(grants.revokedAt),
        eq(grants.moqKind, 'publisher'),
        like(grants.moqRoot, `${tenantPrefix}%`)
      )
    );
  const nodes = new Set<string>();
  for (const { node, path } of [...sessions, ...placed]) {
    if (node !== null && path !== null && covers(path)) nodes.add(node);
  }
  return nodes;
}
