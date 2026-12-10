import { and, countDistinct, eq, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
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

/** Which session to leave out of a count: one being re-admitted, or one whose standing among older ones is asked. */
export interface CountedSession {
  node: string;
  id: string;
  /** Count only sessions that connected before this, so the oldest within a lowered limit keep running. */
  connectedBefore?: Date;
  /**
   * The session's chain of grants. The chain's other sessions are not counted: they are the same holder, on another relay
   * (a dual-homed publisher or reader) or reconnecting to the same one while its old session drains (a relay handing off
   * to its next generation), and the chain already holds its place in the count.
   */
  lineage?: string;
}

/**
 * The tenant's live publishers and viewers that hold load: what its concurrent-session quota counts. A holder is one
 * chain of grants (lineage), however many sessions it runs: a dual-homed publisher on two relays, or one handing off,
 * counts once. A session without a grant counts by itself.
 */
export async function liveSessions(db: Database, tenant: Tenant, at: Moment, except?: CountedSession): Promise<number> {
  const [row] = await db
    .select({
      sessions: countDistinct(sql`coalesce(${grants.lineage}, ${moqSessions.node} || '/' || ${moqSessions.id})`)
    })
    .from(moqSessions)
    .leftJoin(grants, eq(grants.id, moqSessions.grantId))
    .where(
      and(
        isOpen(at),
        ofTenant(tenant),
        inArray(moqSessions.kind, [...COUNTED_KINDS]),
        ne(moqSessions.transport, 'http'),
        except === undefined ? undefined : or(ne(moqSessions.node, except.node), ne(moqSessions.id, except.id)),
        except?.connectedBefore === undefined ? undefined : lt(moqSessions.connectedAt, except.connectedBefore),
        except?.lineage === undefined ? undefined : or(isNull(grants.lineage), ne(grants.lineage, except.lineage))
      )
    );
  return row?.sessions ?? 0;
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
