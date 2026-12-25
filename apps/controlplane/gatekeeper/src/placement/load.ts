import { and, asc, eq, gt, gte, isNotNull, isNull, like, lt, ne, notExists, or, sql, sum } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Queryable as Database } from '../db/client.ts';
import { grants, moqSessions, relayLinks, relayNodes } from '../db/schema.ts';
import { useEnvironment } from '../env/env.ts';
import { isLive } from '../ledger/sessions.ts';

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
 * How old a relay's traffic sample may be and still be its load, or its machine's reading and still be its CPU and
 * memory: a few scheduled runs, each a minute apart.
 */
export const MEASURED_FRESH_MS = 3 * 60 * 1000;

/** How far behind a sample its rates look: sessions connected since are not in them yet, so their weights are added. */
const MEASURED_LAG_MS = 2 * 60 * 1000;

/** What a node was measured carrying, in kbit/s, and when. */
interface Measure {
  kbps: number;
  at: Date;
}

/** Each node's measured traffic, where a fresh sample has a rate. */
async function measuredLoads(db: Database, at: Moment): Promise<Map<string, Measure>> {
  const rows = await db
    .select({ node: relayNodes.node, kbps: relayNodes.measuredKbps, at: relayNodes.measuredAt })
    .from(relayNodes)
    .where(gte(relayNodes.measuredAt, new Date(at.now.getTime() - MEASURED_FRESH_MS)));
  const measured = new Map<string, Measure>();
  for (const row of rows)
    if (row.kbps !== null && row.at !== null) measured.set(row.node, { kbps: row.kbps, at: row.at });
  return measured;
}

/**
 * Each relay node's load, in kbit/s. A node whose traffic was sampled lately (src/relays/traffic.ts) carries what it
 * measured, plus the weights of the sessions that connected too recently to be in that measure. Any other node carries
 * the weights of its live sessions (open and still revalidating). Either way, the credentials placed on it whose
 * sessions have not connected yet are added, unless their chain (lineage) already has a session running: a renewal
 * joins that session in band and adds nothing to what it carries. `excludeGrant` leaves one grant's reservation out,
 * for a session of that grant being admitted, which replaces it.
 */
export async function relayLoads(db: Database, at: Moment, excludeGrant?: string): Promise<Map<string, number>> {
  const measured = await measuredLoads(db, at);
  const sessionGrants = alias(grants, 'session_grants');
  const chainRunning = db
    .select({ one: sql`1` })
    .from(moqSessions)
    .innerJoin(sessionGrants, eq(sessionGrants.id, moqSessions.grantId))
    .where(and(eq(sessionGrants.lineage, grants.lineage), isLive(at)));
  const sessions = await db
    .select({ node: moqSessions.node, connectedAt: moqSessions.connectedAt, weightKbps: moqSessions.weightKbps })
    .from(moqSessions)
    .where(and(isLive(at), gt(moqSessions.weightKbps, 0)));
  const reserved = await db
    .select({ node: grants.moqNode, load: sum(grants.moqWeightKbps).mapWith(Number) })
    .from(grants)
    .where(
      and(
        isNotNull(grants.moqNode),
        gt(grants.moqReservedUntil, at.now),
        isNull(grants.revokedAt),
        excludeGrant === undefined ? undefined : ne(grants.id, excludeGrant),
        notExists(chainRunning)
      )
    )
    .groupBy(grants.moqNode);
  const loads = new Map<string, number>();
  const add = (node: string, load: number) => loads.set(node, (loads.get(node) ?? 0) + load);
  for (const [node, sample] of measured) add(node, sample.kbps);
  for (const session of sessions) {
    const sample = measured.get(session.node);
    const counted = sample !== undefined && session.connectedAt.getTime() < sample.at.getTime() - MEASURED_LAG_MS;
    if (!counted) add(session.node, session.weightKbps);
  }
  for (const { node, load } of reserved) if (node !== null) add(node, load ?? 0);
  return loads;
}

/**
 * Relay nodes taken to be down. One that has gone quiet while it owed gatekeeper a callback: not heard from since
 * `freshSince`, with a session its relay never reported ended that was still
 * revalidating when the relay last called back. A relay with no sessions is never silent that way, as there is nothing
 * it should have said, and a session lost long before the relay's last callback says nothing of it now. Its next
 * callback makes it heard again, and so does each scheduled run that reads its stats (src/relays/traffic.ts). And one
 * whose stats the run could not read, which is known within a minute, sessions or none.
 */
export async function silentNodes(db: Database, at: Moment): Promise<Set<string>> {
  const silenceSeconds = (at.now.getTime() - at.freshSince.getTime()) / 1000;
  const owed = db
    .select({ one: sql`1` })
    .from(moqSessions)
    .where(
      and(
        eq(moqSessions.node, relayNodes.node),
        isNull(moqSessions.endedAt),
        gt(moqSessions.lastSeenAt, sql`${relayNodes.lastSeenAt} - ${silenceSeconds} * interval '1 second'`)
      )
    );
  const rows = await db
    .select({ node: relayNodes.node })
    .from(relayNodes)
    .where(or(isNotNull(relayNodes.unreadSince), and(lt(relayNodes.lastSeenAt, at.freshSince), sql`exists (${owed})`)));
  return new Set(rows.map(row => row.node));
}

/**
 * The nodes carrying a live publisher, or a placed publisher credential, for a path the viewer's root covers or is
 * covered by: where the viewer's broadcast already is. Read within the root's tenant (`namespace/organisation/`). A
 * publisher on two relays (one chain of grants, `lineage`) is where its first live session is: the cheap link it was
 * placed on, which every relay's route prefers, rather than the standby, from which a viewer would pull across the mesh.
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
    .select({
      node: moqSessions.node,
      id: moqSessions.id,
      path: moqSessions.path,
      lineage: grants.lineage,
      connectedAt: moqSessions.connectedAt
    })
    .from(moqSessions)
    .leftJoin(grants, eq(grants.id, moqSessions.grantId))
    .where(and(isLive(at), eq(moqSessions.kind, 'publisher'), like(moqSessions.path, `/${tenantPrefix}%`)))
    .orderBy(asc(moqSessions.connectedAt));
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
  const firsts = new Map<string, string>();
  for (const { node, id, path, lineage } of sessions) {
    const holder = lineage ?? `${node}/${id}`;
    if (covers(path) && !firsts.has(holder)) firsts.set(holder, node);
  }
  const nodes = new Set(firsts.values());
  for (const { node, path } of placed) {
    if (node !== null && path !== null && covers(path)) nodes.add(node);
  }
  return nodes;
}

/** Since when each relay being drained has been (`admin.relays.drain`): placement passes over it. */
export async function drainingNodes(db: Database): Promise<Map<string, Date>> {
  const rows = await db
    .select({ node: relayNodes.node, drainingSince: relayNodes.drainingSince })
    .from(relayNodes)
    .where(isNotNull(relayNodes.drainingSince));
  return new Map(rows.flatMap(row => (row.drainingSince === null ? [] : [[row.node, row.drainingSince] as const])));
}

/**
 * Relay nodes cut off from the rest of the mesh: in a cluster of more than one, those whose links were all lately
 * observed (src/relays/links.ts) and none of them connected. A link is one relay's dial of another, read from the
 * dialer's `/nodes`, and counts for both its ends: the relay last in name order dials nobody, so it is judged by the
 * links dialed to it. A link to a `silent` relay says nothing of the other end (the dead peer is the one cut off), so it
 * is left out: in a cluster of two, the relay that survives its peer is not isolated. A relay with no fresh observation
 * of a link to a live peer is not judged at all.
 */
export async function isolatedNodes(
  db: Database,
  at: Moment,
  nodes: readonly string[],
  silent: ReadonlySet<string> = new Set()
): Promise<Set<string>> {
  if (nodes.length <= 1) return new Set();
  const links = await db
    .select({ dialer: relayLinks.dialer, peer: relayLinks.peer, connected: relayLinks.connected })
    .from(relayLinks)
    .where(
      and(gte(relayLinks.observedAt, new Date(at.now.getTime() - MEASURED_FRESH_MS)), isNotNull(relayLinks.connected))
    );
  const isolated = new Set<string>();
  for (const node of nodes) {
    const own = links.filter(
      link => (link.dialer === node && !silent.has(link.peer)) || (link.peer === node && !silent.has(link.dialer))
    );
    if (own.length > 0 && own.every(link => link.connected !== true)) isolated.add(node);
  }
  return isolated;
}
