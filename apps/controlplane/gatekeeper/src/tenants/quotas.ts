import { and, asc, eq, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Queryable as Database } from '../db/client.ts';
import { grants, moqSessions, quotas, usage } from '../db/schema.ts';
import type { Moment } from '../placement/load.ts';
import { COUNTED_KINDS, type SessionKind } from '../placement/weights.ts';
import { periodOf, type Tenant } from './tenant.ts';

/** A tenant's limits. Undefined is unlimited. */
export interface Limits {
  maxSessions: number | undefined;
  maxMonthlyBytes: number | undefined;
}

/** The tenant's quota row, if it has one; each limit it leaves out (or has none for) is unlimited. */
export async function limitsOf(db: Database, tenant: Tenant): Promise<Limits> {
  const [row] = await db
    .select({ maxSessions: quotas.maxSessions, maxMonthlyBytes: quotas.maxMonthlyBytes })
    .from(quotas)
    .where(and(eq(quotas.namespace, tenant.namespace), eq(quotas.organisation, tenant.organisation)))
    .limit(1);
  return { maxSessions: row?.maxSessions ?? undefined, maxMonthlyBytes: row?.maxMonthlyBytes ?? undefined };
}

const isOpen = (at: Moment) => and(isNull(moqSessions.endedAt), gte(moqSessions.lastSeenAt, at.freshSince));
const ofTenant = (tenant: Tenant) =>
  and(eq(moqSessions.namespace, tenant.namespace), eq(moqSessions.organisation, tenant.organisation));

/** Bytes a second at a weight in kbit/s. */
export const BYTES_PER_KBPS_SECOND = 1000 / 8;

/**
 * What the tenant has moved this month: what ended sessions reported, and what its live sessions are estimated to have
 * moved so far (their weight over the time since they connected), since relays only report bytes at a session's end.
 */
export async function monthlyBytes(db: Database, tenant: Tenant, at: Moment): Promise<number> {
  const [reported] = await db
    .select({ bytes: sql<number>`${usage.bytesSent} + ${usage.bytesReceived}`.mapWith(Number) })
    .from(usage)
    .where(
      and(
        eq(usage.namespace, tenant.namespace),
        eq(usage.organisation, tenant.organisation),
        eq(usage.period, periodOf(at.now))
      )
    );
  const monthStart = new Date(`${periodOf(at.now)}T00:00:00Z`);
  const [estimated] = await db
    .select({
      bytes:
        sql<number>`coalesce(sum(${moqSessions.weightKbps} * ${BYTES_PER_KBPS_SECOND} * extract(epoch from (${at.now.toISOString()}::timestamptz - greatest(${moqSessions.connectedAt}, ${monthStart.toISOString()}::timestamptz)))), 0)`.mapWith(
          Number
        )
    })
    .from(moqSessions)
    .where(and(isOpen(at), ofTenant(tenant)));
  return (reported?.bytes ?? 0) + (estimated?.bytes ?? 0);
}

/** The session being judged: one being admitted or re-admitted, counted as its tenant's newest. */
export interface CountedSession {
  node: string;
  id: string;
  /** Count only sessions that connected before this, so the oldest within a lowered limit keep running. */
  connectedBefore?: Date;
  /**
   * The session's chain of grants. The chain's other sessions are the same holder, on another relay (a dual-homed
   * publisher or reader) or reconnecting to the same one while its old session drains (a relay handing off to its next
   * generation), and the chain holds one place in the count for them (`holderPlaces`).
   */
  lineage?: string;
}

/** A live session as the quota counts it: its holder (chain of grants, or itself without one) and its relay. */
export interface HeldSession {
  holder: string;
  node: string;
}

/**
 * How many dual-homed links a holder's one place covers: a primary and a standby relay. A link to a further relay is
 * no longer a standby, and is counted (and weighed) as a session of its own.
 */
export const HOLDER_NODES = 2;

/**
 * How many of a holder's sessions on one relay its place covers: the live one and, while a relay hands off to its next
 * generation, the one draining beside it. A further concurrent session on that relay counts as one of its own.
 */
export const HOLDER_SESSIONS_PER_NODE = 2;

/**
 * The places `sessions` hold against the concurrent-session quota, given oldest first. Each holder holds one place for
 * its sessions on its first `HOLDER_NODES` relays, at most `HOLDER_SESSIONS_PER_NODE` on each: the real shape of a
 * dual-homed holder mid-handoff. Every session beyond that holds a place of its own, so one credential cannot open
 * sessions without bound while it counts once.
 */
export function holderPlaces(sessions: readonly HeldSession[]): number {
  const holders = new Map<string, Map<string, number>>();
  let places = 0;
  for (const { holder, node } of sessions) {
    // Oldest first: a holder's first session takes its place; one on a relay past its first two, or past two on one of
    // those, takes another.
    let nodes = holders.get(holder);
    if (nodes === undefined) {
      nodes = new Map();
      holders.set(holder, nodes);
      places += 1;
    }
    const onNode = nodes.get(node);
    if (onNode === undefined && nodes.size >= HOLDER_NODES) {
      places += 1;
      continue;
    }
    const count = (onNode ?? 0) + 1;
    nodes.set(node, count);
    if (count > HOLDER_SESSIONS_PER_NODE) places += 1;
  }
  return places;
}

/**
 * The tenant's live publishers and viewers that hold load: what its concurrent-session quota counts, as the places
 * their holders hold (`holderPlaces`). With `except`, the places held beside that session, which is counted as the
 * newest of them: under the limit, it may start or keep running.
 */
export async function liveSessions(db: Database, tenant: Tenant, at: Moment, except?: CountedSession): Promise<number> {
  const rows = await db
    .select({ node: moqSessions.node, id: moqSessions.id, lineage: grants.lineage })
    .from(moqSessions)
    .leftJoin(grants, eq(grants.id, moqSessions.grantId))
    .where(
      and(
        isOpen(at),
        ofTenant(tenant),
        inArray(moqSessions.kind, [...COUNTED_KINDS]),
        ne(moqSessions.transport, 'http'),
        except === undefined ? undefined : or(ne(moqSessions.node, except.node), ne(moqSessions.id, except.id)),
        except?.connectedBefore === undefined ? undefined : lt(moqSessions.connectedAt, except.connectedBefore)
      )
    )
    .orderBy(asc(moqSessions.connectedAt), asc(moqSessions.node), asc(moqSessions.id));
  const sessions: HeldSession[] = rows.map(row => ({ holder: row.lineage ?? `${row.node}/${row.id}`, node: row.node }));
  if (except === undefined) return holderPlaces(sessions);
  sessions.push({ holder: except.lineage ?? `${except.node}/${except.id}`, node: except.node });
  return holderPlaces(sessions) - 1;
}

/** Which quota a tenant is over, if any. */
export type QuotaBreach = 'sessions' | 'bytes';

/**
 * Whether a session of `kind` may start (or keep running) for the tenant. Sessions that carry media are counted
 * against its concurrent-session limit; once over its monthly bytes, only monitors and stats readers are admitted, so
 * the consumer can still see what is going on.
 */
export async function quotaBreach(
  db: Database,
  tenant: Tenant,
  kind: SessionKind,
  at: Moment,
  session?: CountedSession
): Promise<QuotaBreach | undefined> {
  const limits = await limitsOf(db, tenant);
  const counted = COUNTED_KINDS.some(countedKind => countedKind === kind);
  if (!counted) return undefined;
  if (limits.maxSessions !== undefined && (await liveSessions(db, tenant, at, session)) >= limits.maxSessions) {
    return 'sessions';
  }
  if (limits.maxMonthlyBytes !== undefined && (await monthlyBytes(db, tenant, at)) >= limits.maxMonthlyBytes) {
    return 'bytes';
  }
  return undefined;
}
