import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  grants,
  irohActiveRelay,
  irohLeases,
  moqSessions,
  quotas,
  relayLinks,
  relayMachines,
  relayNodes,
  usage
} from '../db/schema.ts';
import { useEnvironment } from '../env/env.ts';
import { GatekeeperError } from '../errors.ts';
import { MEASURED_FRESH_MS, moment } from '../placement/load.ts';
import { limitedBy, relayStandings, type RelayStanding } from '../placement/place.ts';
import { activeIrohRelay } from '../relays/iroh-active.ts';
import { machineStandings, type MachineStanding } from '../relays/machines.ts';
import { liveSessions, monthlyBytes } from './quotas.ts';
import { periodFromMonth, periodOf, type Tenant } from './tenant.ts';

// What the consumer-scoped and admin operations read and write. Consumer routes pass their own namespace; admin
// routes pass the one asked for, or none for every namespace.

const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._~-]{1,64}$/u;

/** An organisation: one canonical path segment, the first of a consumer's roots. */
export const OrganisationSchema = z.string().regex(SEGMENT, 'Expected one canonical path segment');
export type Organisation = z.output<typeof OrganisationSchema>;

/** A calendar month, `YYYY-MM`. */
export const MonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u, 'Expected a month as YYYY-MM');
export type Month = z.output<typeof MonthSchema>;

/** How many records a list returns at most. */
export const LimitSchema = z.coerce.number().int().min(1).max(500).default(100);
export type Limit = z.output<typeof LimitSchema>;

const timestamp = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/u, 'Z');
const optionalTimestamp = (date: Date | null) => (date === null ? null : timestamp(date));

export interface SessionFilter {
  namespace?: string;
  organisation?: string;
  node?: string;
  limit: number;
}

/** What is live: the open sessions in the ledger, newest first, with whether each still revalidates. */
export async function listSessions(filter: SessionFilter) {
  const db = await useEnvironment().database();
  const at = moment();
  const rows = await db
    .select()
    .from(moqSessions)
    .where(
      and(
        isNull(moqSessions.endedAt),
        filter.namespace === undefined ? undefined : eq(moqSessions.namespace, filter.namespace),
        filter.organisation === undefined ? undefined : eq(moqSessions.organisation, filter.organisation),
        filter.node === undefined ? undefined : eq(moqSessions.node, filter.node)
      )
    )
    .orderBy(desc(moqSessions.connectedAt))
    .limit(filter.limit);
  return rows.map(row => ({
    node: row.node,
    id: row.id,
    grant_id: row.grantId,
    namespace: row.namespace,
    organisation: row.organisation,
    subject: row.subject,
    path: row.path,
    transport: row.transport,
    kind: row.kind,
    weight_kbps: row.weightKbps,
    connected_at: timestamp(row.connectedAt),
    last_seen_at: timestamp(row.lastSeenAt),
    /** False once it has stopped revalidating: it no longer counts against its relay or its quotas. */
    live: row.lastSeenAt >= at.freshSince
  }));
}

export interface UsageFilter {
  namespace?: string;
  organisation?: string;
  /** `YYYY-MM`; the current month by default. */
  month?: string;
}

/** Bytes and minutes per organisation for a month, from the sessions that ended in it. */
export async function readUsage(filter: UsageFilter) {
  const { month, organisations } = await usageRows(filter);
  return {
    month,
    organisations: organisations.map(row => ({
      namespace: row.namespace,
      organisation: row.organisation,
      bytes_sent: row.bytesSent,
      bytes_received: row.bytesReceived,
      minutes: Math.round((row.sessionSeconds / 60) * 100) / 100,
      sessions: row.sessions
    }))
  };
}

/**
 * Usage as an administrator reads it: what ended sessions reported, beside what the relays metered of each
 * organisation's stats tier, live and lost sessions included, which billing is to move to once the two are compared.
 */
export async function readMeteredUsage(filter: UsageFilter) {
  const { month, organisations } = await usageRows(filter);
  return {
    month,
    organisations: organisations.map(row => ({
      namespace: row.namespace,
      organisation: row.organisation,
      bytes_sent: row.bytesSent,
      bytes_received: row.bytesReceived,
      metered_bytes_sent: row.meteredBytesSent,
      metered_bytes_received: row.meteredBytesReceived,
      minutes: Math.round((row.sessionSeconds / 60) * 100) / 100,
      sessions: row.sessions
    }))
  };
}

/** The month's usage rows, by organisation. */
async function usageRows(filter: UsageFilter) {
  const db = await useEnvironment().database();
  const period =
    filter.month === undefined ? periodOf(new Date(useEnvironment().clock())) : periodFromMonth(filter.month);
  if (period === undefined) throw new GatekeeperError('not_found');
  const rows = await db
    .select()
    .from(usage)
    .where(
      and(
        eq(usage.period, period),
        filter.namespace === undefined ? undefined : eq(usage.namespace, filter.namespace),
        filter.organisation === undefined ? undefined : eq(usage.organisation, filter.organisation)
      )
    )
    .orderBy(asc(usage.namespace), asc(usage.organisation));
  return { month: period.slice(0, 7), organisations: rows };
}

/** Each organisation's limits in a namespace (or every namespace), with what counts against them now. */
export async function listQuotas(namespace?: string) {
  const db = await useEnvironment().database();
  const at = moment();
  const rows = await db
    .select()
    .from(quotas)
    .where(namespace === undefined ? undefined : eq(quotas.namespace, namespace))
    .orderBy(asc(quotas.namespace), asc(quotas.organisation));
  return Promise.all(
    rows.map(async row => {
      const tenant = { namespace: row.namespace, organisation: row.organisation };
      const [sessions, bytes] = await Promise.all([liveSessions(db, tenant, at), monthlyBytes(db, tenant, at)]);
      return {
        namespace: row.namespace,
        organisation: row.organisation,
        max_sessions: row.maxSessions,
        max_monthly_bytes: row.maxMonthlyBytes,
        /** What the limits are checked against: live publisher and viewer sessions, and this month's bytes so far. */
        used: { sessions, monthly_bytes: Math.round(bytes) },
        updated_at: timestamp(row.updatedAt),
        updated_by: row.updatedBy
      };
    })
  );
}

/** A tenant's limits: null, or left out, is unlimited. */
export const QuotaLimitsSchema = z.strictObject({
  max_sessions: z
    .int()
    .min(0)
    .max(1_000_000)
    .nullable()
    .default(null)
    .describe('Publisher and viewer sessions open at once. Monitors and stats readers are not counted.'),
  max_monthly_bytes: z
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .nullable()
    .default(null)
    .describe(
      'Bytes sent and received in a calendar month (UTC): what ended sessions reported, and live ones are estimated to have moved.'
    )
});
export type QuotaLimits = z.output<typeof QuotaLimitsSchema>;

/** Set a tenant's limits. Applied to new sessions at once, and to live ones at their next revalidation. */
export async function setQuota(tenant: Tenant, limits: QuotaLimits, by: string) {
  const db = await useEnvironment().database();
  const now = new Date(useEnvironment().clock());
  const values = {
    maxSessions: limits.max_sessions,
    maxMonthlyBytes: limits.max_monthly_bytes,
    updatedAt: now,
    updatedBy: by
  };
  await db
    .insert(quotas)
    .values({ ...tenant, ...values })
    .onConflictDoUpdate({ target: [quotas.namespace, quotas.organisation], set: values });
  const [quota] = (await listQuotas(tenant.namespace)).filter(entry => entry.organisation === tenant.organisation);
  if (quota === undefined) throw new Error('The quota just set is missing');
  console.info(JSON.stringify({ event: 'quota_set', ...tenant, ...limits, by }));
  return quota;
}

/** Remove a tenant's limits, leaving it unlimited. */
export async function deleteQuota(tenant: Tenant, by: string): Promise<void> {
  const db = await useEnvironment().database();
  const deleted = await db
    .delete(quotas)
    .where(and(eq(quotas.namespace, tenant.namespace), eq(quotas.organisation, tenant.organisation)))
    .returning({ namespace: quotas.namespace });
  if (deleted.length === 0) throw new GatekeeperError('not_found');
  console.info(JSON.stringify({ event: 'quota_deleted', ...tenant, by }));
}

export const GrantStatusSchema = z.enum(['active', 'revoked', 'expired', 'all']).default('active');
export type GrantStatus = z.output<typeof GrantStatusSchema>;

export interface GrantFilter {
  namespace?: string;
  organisation?: string;
  subject?: string;
  status: GrantStatus;
  /** Only grants issued before this one, by ID: the previous page's last. */
  before?: string;
  limit: number;
}

/** Grant audit records, newest first. */
export async function listGrants(filter: GrantFilter) {
  const db = await useEnvironment().database();
  const now = new Date(useEnvironment().clock());
  const status = {
    active: and(isNull(grants.revokedAt), gte(grants.expiresAt, now)),
    revoked: sql`${grants.revokedAt} is not null`,
    expired: and(isNull(grants.revokedAt), lt(grants.expiresAt, now)),
    all: undefined
  }[filter.status];
  const rows = await db
    .select()
    .from(grants)
    .where(
      and(
        status,
        filter.namespace === undefined ? undefined : eq(grants.namespace, filter.namespace),
        filter.organisation === undefined ? undefined : eq(grants.organisation, filter.organisation),
        filter.subject === undefined ? undefined : eq(grants.subject, filter.subject),
        filter.before === undefined ? undefined : lt(grants.id, filter.before)
      )
    )
    .orderBy(desc(grants.id))
    .limit(filter.limit);
  return rows.map(row => ({
    id: row.id,
    namespace: row.namespace,
    organisation: row.organisation,
    subject: row.subject,
    moq:
      row.moqRoot === null
        ? null
        : {
            root: row.moqRoot,
            publish: row.moqPublish ?? [],
            subscribe: row.moqSubscribe ?? [],
            kind: row.moqKind,
            weight_kbps: row.moqWeightKbps,
            node: row.moqNode
          },
    iroh_endpoint_id: row.irohEndpointId,
    issued_at: timestamp(row.issuedAt),
    expires_at: timestamp(row.expiresAt),
    revoked_at: optionalTimestamp(row.revokedAt),
    revoked_by: row.revokedBy
  }));
}

export interface RevocationTarget {
  id?: string;
  namespace?: string;
  organisation?: string;
  subject?: string;
}

/**
 * Revoke unrevoked grants, each with the rest of its renewal chain (its lineage): their Iroh leases stop admitting at
 * once, and their MoQ sessions close at their next revalidation, including those running on a credential renewed in
 * band. Returns how many were revoked.
 */
export async function revokeGrants(target: RevocationTarget, by: string): Promise<number> {
  const db = await useEnvironment().database();
  const now = new Date(useEnvironment().clock());
  const revocation = { revokedAt: now, revokedBy: by, moqReservedUntil: null };
  const revoked = await db.transaction(async tx => {
    // Each part of the target given narrows what is revoked; already revoked grants are left as they were.
    const targeted = await tx
      .update(grants)
      .set(revocation)
      .where(
        and(
          isNull(grants.revokedAt),
          target.id === undefined ? undefined : eq(grants.id, target.id),
          target.namespace === undefined ? undefined : eq(grants.namespace, target.namespace),
          target.organisation === undefined ? undefined : eq(grants.organisation, target.organisation),
          target.subject === undefined ? undefined : eq(grants.subject, target.subject)
        )
      )
      .returning({ id: grants.id, lineage: grants.lineage });
    const lineages = [...new Set(targeted.map(row => row.lineage))];
    const chained =
      lineages.length === 0
        ? []
        : await tx
            .update(grants)
            .set(revocation)
            .where(and(isNull(grants.revokedAt), inArray(grants.lineage, lineages)))
            .returning({ id: grants.id });
    const rows = [...targeted, ...chained];
    for (const { id } of rows) {
      await tx.update(irohLeases).set({ status: 'revoked' }).where(eq(irohLeases.grantId, id));
    }
    return rows.length;
  });
  console.info(JSON.stringify({ event: 'grants_revoked', ...target, count: revoked, by }));
  return revoked;
}

/**
 * A relay's state: being drained, silent, cut off from every other relay, over a hard limit, over a soft one, or within
 * them all. Placement passes over the first three.
 */
function relayState(standing: RelayStanding) {
  if (standing.drainingSince !== null) return 'draining' as const;
  if (standing.silent) return 'silent' as const;
  if (standing.isolated) return 'isolated' as const;
  if (limitedBy(standing, 'hard') !== undefined) return 'over_hard' as const;
  if (limitedBy(standing, 'soft') !== undefined) return 'over_soft' as const;
  return 'ok' as const;
}

/** A machine's reading as the admin operations give it: shares as fractions of the whole. */
function machineOf(machine: MachineStanding | undefined) {
  if (machine === undefined) return null;
  return {
    cpu: machine.cpu,
    memory: machine.memory,
    memory_total_mb: machine.memoryTotalMb,
    load1: machine.load1,
    read_at: timestamp(machine.at)
  };
}

/**
 * Every configured relay: its budgets, expected load and health, how many sessions it carries, and what its machine
 * was lately read to be using of its CPU and memory, against their limits.
 */
export async function listRelays() {
  const db = await useEnvironment().database();
  const at = moment();
  const standings = await relayStandings(db, at);
  const links = await db
    .select({
      dialer: relayLinks.dialer,
      peer: relayLinks.peer,
      connected: relayLinks.connected,
      lastConnectedAt: relayLinks.lastConnectedAt,
      observedAt: relayLinks.observedAt
    })
    .from(relayLinks)
    .orderBy(asc(relayLinks.dialer), asc(relayLinks.peer));
  /** A relay's links, whichever end dials, as the dialer last said of them. */
  const linksOf = (node: string) =>
    links
      .filter(link => link.dialer === node || link.peer === node)
      .map(link => ({
        /** The relay at the other end. */
        node: link.dialer === node ? link.peer : link.dialer,
        /** Whether this relay dials it (`out`) or it dials this relay (`in`). */
        direction: link.dialer === node ? ('out' as const) : ('in' as const),
        /** Null until the dialer's `/nodes` has been read with the link in it. */
        connected: link.connected,
        last_connected_at: optionalTimestamp(link.lastConnectedAt),
        observed_at: optionalTimestamp(link.observedAt)
      }));
  const counts = await db
    .select({ node: moqSessions.node, sessions: sql<number>`count(*)`.mapWith(Number) })
    .from(moqSessions)
    .where(and(isNull(moqSessions.endedAt), gte(moqSessions.lastSeenAt, at.freshSince)))
    .groupBy(moqSessions.node);
  const sessionsOn = new Map(counts.map(row => [row.node, row.sessions]));
  const sessionsOf = (node: string) => sessionsOn.get(node) ?? 0;
  const limits = useEnvironment().variables.MOQ_RESOURCE_LIMITS;
  return standings.map(standing => ({
    node: standing.relay.node,
    url: standing.relay.url,
    latitude: standing.relay.latitude,
    longitude: standing.relay.longitude,
    capacity_kbps: standing.relay.capacity_kbps,
    soft_budget_kbps: Math.round(standing.soft),
    hard_budget_kbps: Math.round(standing.hard),
    load_kbps: standing.load,
    sessions: sessionsOf(standing.relay.node),
    /** Silent relays have stopped revalidating their sessions and are passed over by placement. */
    silent: standing.silent,
    /** Cut off from every other relay, as their links were last read: passed over by placement as if silent. */
    isolated: standing.isolated,
    /** Since when an administrator has been draining it (`admin.relays.drain`); null when they are not. */
    draining_since: optionalTimestamp(standing.drainingSince),
    links: linksOf(standing.relay.node),
    state: relayState(standing),
    /** Which limit the state is for: the budget of traffic, or the machine's CPU or memory. Null within them all. */
    limited_by: limitedBy(standing, 'hard') ?? limitedBy(standing, 'soft') ?? null,
    /** The machine's reading; null without one in the last few minutes, when only the budget limits the relay. */
    machine: machineOf(standing.machine),
    resource_limits: limits
  }));
}

/** An Iroh relay's reading as it was recorded. */
interface IrohReadingRow {
  clients: number | null;
  kbps: number | null;
  at: Date | null;
}

/** Endpoints connected, and what the relay carried between its last two readings: null without a recent reading. */
function irohReadingOf(reading: IrohReadingRow | undefined) {
  return {
    clients: reading?.clients ?? null,
    kbps: reading?.kbps ?? null,
    read_at: optionalTimestamp(reading?.at ?? null)
  };
}

/**
 * The Iroh relays: the URL every endpoint is given, how many leases admit endpoints to it now, and each relay behind
 * it, with whether it is the one in use, what it was lately read to be carrying, and its machine's reading.
 */
export async function listIrohRelays() {
  const environment = useEnvironment();
  const db = await environment.database();
  const now = new Date(environment.clock());
  const freshSince = new Date(now.getTime() - MEASURED_FRESH_MS);
  const [active, machines] = await Promise.all([activeIrohRelay(db), machineStandings(db, freshSince)]);
  const [moved] = await db.select({ node: irohActiveRelay.node, since: irohActiveRelay.since }).from(irohActiveRelay);
  const [leased] = await db
    .select({ leases: sql<number>`count(*)`.mapWith(Number) })
    .from(irohLeases)
    .where(and(eq(irohLeases.status, 'active'), gt(irohLeases.expiresAt, now)));
  const readings = await db
    .select({
      node: relayMachines.node,
      clients: relayMachines.irohClients,
      kbps: relayMachines.irohKbps,
      at: relayMachines.irohAt
    })
    .from(relayMachines)
    .where(gte(relayMachines.irohAt, freshSince));
  const readingOf = new Map(readings.map(reading => [reading.node, reading]));
  return {
    url: environment.variables.IROH_RELAY_URL,
    /** Leases that admit an endpoint now: active and unexpired. */
    leases: leased?.leases ?? 0,
    relays: environment.variables.IROH_RELAYS.map(relay => ({
      node: relay.node,
      url: relay.url,
      address: relay.address,
      /** Whether the shared URL resolves to this relay, which alone admits endpoints. The others stand by. */
      in_use: relay.node === active?.node,
      /** When it took over from another; null for the first relay, in use from the start, and for one standing by. */
      in_use_since: relay.node === active?.node && moved?.node === relay.node ? timestamp(moved.since) : null,
      ...irohReadingOf(readingOf.get(relay.node)),
      machine: machineOf(machines.get(relay.node))
    }))
  };
}

/**
 * Start or stop draining a configured relay: while it drains, placement passes over it and every link to or from it
 * is quoted at a high cost, so routes through it lose to any other. Its sessions are left to end. Draining a relay
 * already draining keeps when it started.
 */
export async function setRelayDraining(node: string, draining: boolean, by: string) {
  const environment = useEnvironment();
  if (!environment.variables.MOQ_RELAYS.some(relay => relay.node === node)) throw new GatekeeperError('not_found');
  const db = await environment.database();
  const now = new Date(environment.clock());
  const drainingSince = draining ? now : null;
  const [row] = await db
    .insert(relayNodes)
    .values({ node, firstSeenAt: now, lastSeenAt: now, drainingSince })
    .onConflictDoUpdate({
      target: relayNodes.node,
      set: { drainingSince: draining ? sql`coalesce(${relayNodes.drainingSince}, excluded.draining_since)` : null }
    })
    .returning({ drainingSince: relayNodes.drainingSince });
  console.info(JSON.stringify({ event: 'moq_relay_draining', node, draining, by }));
  return { node, draining_since: optionalTimestamp(row?.drainingSince ?? null) };
}
