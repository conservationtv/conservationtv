import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp
} from 'drizzle-orm/pg-core';

// Only relay state lives here: no application users, roles or permissions. A tenant is a consumer's namespace and an
// organisation beneath it, the first segment of the consumer's MoQ roots; gatekeeper knows nothing else about either.

const instant = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * The environment's consumers: each holds a token to exchange grants, and its MoQ roots are placed beneath its
 * namespace. Only the token's SHA-256 digest is kept. A suspended consumer's token is refused, and nothing it issued
 * before is revoked by that alone.
 */
export const consumers = pgTable('consumers', {
  namespace: text('namespace').primaryKey(),
  tokenDigest: text('token_digest').notNull().unique(),
  createdAt: instant('created_at').notNull(),
  updatedAt: instant('updated_at').notNull(),
  /** Who last changed it: an administrator's Access identity. */
  updatedBy: text('updated_by').notNull(),
  suspendedAt: instant('suspended_at')
});

/** What a MoQ session is expected to carry, which decides its weight against a relay's budget. */
export const moqSessionKind = pgEnum('moq_session_kind', ['publisher', 'viewer', 'monitor', 'stats', 'peer']);

/** One audit record per successful exchange. `grant_id` links the MoQ token and Iroh lease it produced. */
export const grants = pgTable(
  'grants',
  {
    id: text('id').primaryKey(),
    /**
     * The first grant of the renewal chain this one continues; its own ID for a first grant. A chain is revoked as one,
     * so a session that renewed its credential in band does not outlive revoking the grant it connected with.
     */
    lineage: text('lineage').notNull(),
    /** The consumer that exchanged it. `subject` is that consumer's own label, unique only within its namespace. */
    namespace: text('namespace').notNull(),
    subject: text('subject').notNull(),
    /** The tenant within the namespace: the MoQ root's first segment. Absent for an Iroh-only grant. */
    organisation: text('organisation'),
    /** The root the MoQ token was signed for, beneath the namespace. */
    moqRoot: text('moq_root'),
    moqPublish: text('moq_publish').array(),
    moqSubscribe: text('moq_subscribe').array(),
    moqKind: moqSessionKind('moq_kind'),
    /** The load each session of this grant is expected to put on its relay, in kbit/s. */
    moqWeightKbps: integer('moq_weight_kbps'),
    /** The relay the credential names, as its node reports itself on callbacks. */
    moqNode: text('moq_node'),
    /** Until then, the grant's weight counts against its relay before any session of it connects. */
    moqReservedUntil: instant('moq_reserved_until'),
    irohEndpointId: text('iroh_endpoint_id'),
    issuedAt: instant('issued_at').notNull(),
    expiresAt: instant('expires_at').notNull(),
    revokedAt: instant('revoked_at'),
    /** Who revoked it: an administrator's Access identity. */
    revokedBy: text('revoked_by')
  },
  table => [
    index().on(table.namespace, table.subject),
    index().on(table.namespace, table.organisation),
    index().on(table.issuedAt),
    index().on(table.lineage),
    index('grants_moq_reservations_idx')
      .on(table.moqNode, table.moqReservedUntil)
      .where(sql`${table.moqReservedUntil} is not null`)
  ]
);

export const irohLeaseStatus = pgEnum('iroh_lease_status', ['active', 'revoked']);

/** Short-lived admission state the Iroh relay's access callout checks. */
export const irohLeases = pgTable(
  'iroh_leases',
  {
    id: text('id').primaryKey(),
    endpointId: text('endpoint_id').notNull(),
    grantId: text('grant_id')
      .notNull()
      .references(() => grants.id),
    subject: text('subject').notNull(),
    expiresAt: instant('expires_at').notNull(),
    status: irohLeaseStatus('status').notNull().default('active'),
    createdAt: instant('created_at').notNull()
  },
  table => [index().on(table.endpointId, table.expiresAt), index().on(table.grantId)]
);

/**
 * The session ledger: one row per MoQ session a relay admitted, from its `connect` callback, kept fresh by its
 * revalidations and closed by its `end`. A session is identified by the relay's node and the relay's own session ID.
 * Peer sessions (other relays) are recorded too, without a tenant: their revalidations are each relay's heartbeat.
 */
export const moqSessions = pgTable(
  'moq_sessions',
  {
    node: text('node').notNull(),
    id: text('id').notNull(),
    /** Absent for a cluster peer, which presents the cluster token rather than a grant. */
    grantId: text('grant_id').references(() => grants.id),
    namespace: text('namespace'),
    organisation: text('organisation'),
    subject: text('subject'),
    /** The path the session dialed, as the relay reported it. */
    path: text('path').notNull(),
    transport: text('transport').notNull(),
    kind: moqSessionKind('kind').notNull(),
    weightKbps: integer('weight_kbps').notNull(),
    connectedAt: instant('connected_at').notNull(),
    lastSeenAt: instant('last_seen_at').notNull(),
    endedAt: instant('ended_at'),
    /** The relay's reason, or `lost` when it stopped revalidating and never reported an end. */
    endReason: text('end_reason'),
    durationSeconds: doublePrecision('duration_seconds'),
    bytesSent: bigint('bytes_sent', { mode: 'number' }),
    bytesReceived: bigint('bytes_received', { mode: 'number' })
  },
  table => [
    primaryKey({ columns: [table.node, table.id] }),
    index('moq_sessions_open_node_idx')
      .on(table.node, table.lastSeenAt)
      .where(sql`${table.endedAt} is null`),
    index('moq_sessions_open_tenant_idx')
      .on(table.namespace, table.organisation, table.connectedAt)
      .where(sql`${table.endedAt} is null`),
    index().on(table.grantId),
    index().on(table.endedAt)
  ]
);

/**
 * A credential attached to a live session in band (moq-lite-07 AUTH): its own grant, revalidated and ended apart from
 * the session's. The session's first credential is the session row itself; these are the ones added after it. A session
 * outlives its first grant on them, so its `lastSeenAt` is kept fresh by their revalidations too.
 */
export const moqSessionCredentials = pgTable(
  'moq_session_credentials',
  {
    node: text('node').notNull(),
    sessionId: text('session_id').notNull(),
    /** The relay's ID for the attachment (`auth`), which its revalidations and end carry. */
    auth: text('auth').notNull(),
    grantId: text('grant_id')
      .notNull()
      .references(() => grants.id),
    attachedAt: instant('attached_at').notNull(),
    lastSeenAt: instant('last_seen_at').notNull(),
    endedAt: instant('ended_at'),
    /** The relay's reason, or the session's own when the session ended with the credential still attached. */
    endReason: text('end_reason')
  },
  table => [primaryKey({ columns: [table.node, table.sessionId, table.auth] }), index().on(table.grantId)]
);

/**
 * Which of the Iroh relays is the one in use, the one the relays' shared name points at: one row at most. With none,
 * it is the first configured (src/relays/iroh-active.ts).
 */
export const irohActiveRelay = pgTable('iroh_active_relay', {
  /** Always `active`: what keeps the table to one row. */
  id: text('id').primaryKey(),
  node: text('node').notNull(),
  /** When it became the one in use. */
  since: instant('since').notNull()
});

/**
 * Each relay node gatekeeper has heard from. `silent_since` is set when its sessions stop revalidating, which keeps
 * it out of placement, and cleared by its next callback.
 */
export const relayNodes = pgTable('relay_nodes', {
  node: text('node').primaryKey(),
  firstSeenAt: instant('first_seen_at').notNull(),
  lastSeenAt: instant('last_seen_at').notNull(),
  silentSince: instant('silent_since'),
  /**
   * Since when an administrator has been emptying the relay (`admin.relays.drain`): placement passes over it, and every
   * link to or from it is quoted at a high cost, so routes through it lose to any other.
   */
  drainingSince: instant('draining_since'),
  /** Since when the scheduled run has not been able to read the node's stats: it is taken to be down until it can. */
  unreadSince: instant('unread_since'),
  /** What the node carried, received and sent together, when its traffic was last sampled; absent until two samples. */
  measuredKbps: integer('measured_kbps'),
  /**
   * Every byte the node had received and sent at `measuredAt`, over every stats tier: its `totals.json`, cumulative for
   * the relay's run (src/relays/traffic.ts). What the next sample's rate is measured from, and how a restart shows:
   * a total lower than this one starts every tier's count again, which metering takes as all new.
   */
  measuredBytes: bigint('measured_bytes', { mode: 'number' }),
  measuredAt: instant('measured_at')
});

/**
 * A link between two MoQ relays, as gatekeeper issues and observes it: `dialer` dials `peer` (the relay after it in
 * name order) with the token gatekeeper's peer list gave it, kept so the list hands out the same token until it is
 * due to be renewed (src/relays/peers.ts). The rest is what the dialer's `/nodes` said of the link when last read
 * (src/relays/links.ts); absent until it is read.
 */
export const relayLinks = pgTable(
  'relay_links',
  {
    dialer: text('dialer').notNull(),
    peer: text('peer').notNull(),
    token: text('token').notNull(),
    tokenExpiresAt: instant('token_expires_at').notNull(),
    /** Whether the dialer holds a connection to the peer. */
    connected: boolean('connected'),
    /** When a session of the link last connected, as near as the dialer's count of seconds tells. */
    lastConnectedAt: instant('last_connected_at'),
    /** When the dialer's `/nodes` was last read with the link in it. */
    observedAt: instant('observed_at')
  },
  table => [primaryKey({ columns: [table.dialer, table.peer] })]
);

/**
 * What each relay machine was last read to be doing, by its node name: the machine itself, from its Netdata, and the
 * Iroh relay on it, from the relay's metrics. Read by the scheduled run through the machine's tunnel
 * (src/relays/machines.ts). The two are read apart, so each half has its own time, and keeps what it last read when
 * a run cannot read it: whoever uses a reading checks how old it is.
 */
export const relayMachines = pgTable('relay_machines', {
  node: text('node').primaryKey(),
  /** The share of every core in use, averaged over the minute before `machineAt`, as a fraction. */
  cpu: doublePrecision('cpu'),
  /** The share of memory in use, not counting what the kernel caches, as a fraction. */
  memory: doublePrecision('memory'),
  memoryTotalMb: integer('memory_total_mb'),
  load1: doublePrecision('load1'),
  machineAt: instant('machine_at'),
  /** Endpoints connected to the Iroh relay: those it has accepted, less those that have left. */
  irohClients: integer('iroh_clients'),
  /** Every byte the Iroh relay has received and sent since it started, and the rate between the last two readings. */
  irohBytes: bigint('iroh_bytes', { mode: 'number' }),
  irohKbps: integer('iroh_kbps'),
  irohAt: instant('iroh_at')
});

/**
 * What each relay node has carried for each stats tier, as the node's `totals.json` counts it: cumulative for the
 * node's run (src/relays/traffic.ts). Each tenant's sample is what its metered usage is the difference from.
 */
export const relayTierTraffic = pgTable(
  'relay_tier_traffic',
  {
    node: text('node').notNull(),
    /** `<namespace>/<organisation>`, `cluster` (the relays' own links), or the empty default tier. */
    tier: text('tier').notNull(),
    /** Payload the node received (its `subscriber` side) and sent (its `publisher` side). */
    bytesReceived: bigint('bytes_received', { mode: 'number' }).notNull(),
    bytesSent: bigint('bytes_sent', { mode: 'number' }).notNull(),
    /** What the tier's sessions moved on the wire, framing and retransmissions included: for costing, never billing. */
    wireReceived: bigint('wire_received', { mode: 'number' }).notNull(),
    wireSent: bigint('wire_sent', { mode: 'number' }).notNull(),
    /** Sessions open on the node in the tier: those started, less those ended. */
    sessions: integer('sessions').notNull(),
    /**
     * How the tier's connections fared, for our own operations (charted first, weighed in placement later): times a
     * write blocked with all the peer's connection-level credit spent; microseconds data ready to send was held back by
     * the pacer, which climbs on a node saturating before its CPU says so; and sent wire bytes declared lost, which over
     * `wireSent` is the tier's loss.
     */
    creditStalls: bigint('credit_stalls', { mode: 'number' }).notNull().default(0),
    pacingBlockedUs: bigint('pacing_blocked_us', { mode: 'number' }).notNull().default(0),
    wireLost: bigint('wire_lost', { mode: 'number' }).notNull().default(0),
    /**
     * Sessions refused before admission, by the relay's reason (`refused`, `unavailable`, `request`, `forbidden`,
     * `membership`, `expired`): only those it has refused any for.
     */
    sessionsRefused: jsonb('sessions_refused').$type<Record<string, number>>().notNull().default({}),
    sampledAt: instant('sampled_at').notNull()
  },
  table => [primaryKey({ columns: [table.node, table.tier] })]
);

/**
 * What each relay node has carried of each live root (a delivery), as the root's own view of the node's stats counts
 * it: cumulative bytes it received (from the root's publishers) and sent (to its viewers), the rates between the last
 * two samples, and how many it sends the root's broadcasts to. A root no longer sampled keeps its row for a while, so
 * the next session on its path is weighed by it (src/placement/measured.ts).
 */
export const relayTraffic = pgTable(
  'relay_traffic',
  {
    node: text('node').notNull(),
    /** The root's path on the relay, without a leading slash. */
    path: text('path').notNull(),
    bytesReceived: bigint('bytes_received', { mode: 'number' }).notNull(),
    bytesSent: bigint('bytes_sent', { mode: 'number' }).notNull(),
    /** Absent until a second sample, and unchanged by a sample whose counters went backwards (a relay restarted). */
    receivedKbps: integer('received_kbps'),
    sentKbps: integer('sent_kbps'),
    /** Subscriptions the node sent the root's broadcasts to when sampled: its viewers there. */
    viewers: integer('viewers'),
    sampledAt: instant('sampled_at').notNull()
  },
  table => [primaryKey({ columns: [table.node, table.path] }), index().on(table.path)]
);

/**
 * Usage per tenant per calendar month (UTC), from each session's `end`: what the relays report it moved and how long
 * it was admitted. Bytes are only reported at the end, and only where the transport counts them. Metered bytes are
 * what the relays counted under the tenant's stats tier, sampled every minute (src/relays/traffic.ts), so a session
 * still running, or lost with its relay, counts too.
 */
export const usage = pgTable(
  'usage',
  {
    namespace: text('namespace').notNull(),
    organisation: text('organisation').notNull(),
    /** The first day of the month, `YYYY-MM-01`. */
    period: date('period', { mode: 'string' }).notNull(),
    bytesSent: bigint('bytes_sent', { mode: 'number' }).notNull().default(0),
    bytesReceived: bigint('bytes_received', { mode: 'number' }).notNull().default(0),
    sessionSeconds: doublePrecision('session_seconds').notNull().default(0),
    sessions: integer('sessions').notNull().default(0),
    /** Payload the relays sent the tenant's sessions, and received from them, as their stats count it. */
    meteredBytesSent: bigint('metered_bytes_sent', { mode: 'number' }).notNull().default(0),
    meteredBytesReceived: bigint('metered_bytes_received', { mode: 'number' }).notNull().default(0)
  },
  table => [primaryKey({ columns: [table.namespace, table.organisation, table.period] })]
);

/**
 * A tenant's limits, which gatekeeper enforces at exchange, connect and revalidation. An absent row, or an absent
 * limit, is unlimited.
 */
export const quotas = pgTable(
  'quotas',
  {
    namespace: text('namespace').notNull(),
    organisation: text('organisation').notNull(),
    /** Publisher and viewer sessions open at once; monitors and stats readers are not counted. */
    maxSessions: integer('max_sessions'),
    /** Bytes sent and received in a calendar month (UTC), reported and estimated. */
    maxMonthlyBytes: bigint('max_monthly_bytes', { mode: 'number' }),
    updatedAt: instant('updated_at').notNull(),
    /** The consumer (`consumer:<namespace>`) or administrator (its Access identity) that set it. */
    updatedBy: text('updated_by').notNull()
  },
  table => [primaryKey({ columns: [table.namespace, table.organisation] })]
);
