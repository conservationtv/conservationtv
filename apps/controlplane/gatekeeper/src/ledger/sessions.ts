import { and, eq, exists, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database, Queryable } from '../db/client.ts';
import { grants, moqSessionCredentials, moqSessions, relayNodes, usage } from '../db/schema.ts';
import { useEnvironment } from '../env/env.ts';
import type { SessionKind } from '../placement/weights.ts';
import { periodOf, type Tenant } from '../tenants/tenant.ts';

/** A session as a relay reported it: its node and its own ID, the path it dialed and how it arrived. */
export interface ReportedSession {
  node: string;
  id: string;
  path: string;
  transport: string;
}

/** What gatekeeper admitted the session as. */
export interface AdmittedSession {
  grantId?: string;
  tenant?: Tenant;
  subject?: string;
  kind: SessionKind;
  weightKbps: number;
}

/** How a session ended, as its relay reported it. */
export interface EndedSession {
  reason: string;
  durationSeconds: number;
  bytesSent: number;
  bytesReceived: number;
}

/** The relay has called back: it is alive, so it is no longer silent. */
async function touchNode(db: Database, node: string, at: Date): Promise<void> {
  await db
    .insert(relayNodes)
    .values({ node, firstSeenAt: at, lastSeenAt: at })
    .onConflictDoUpdate({ target: relayNodes.node, set: { lastSeenAt: at, silentSince: null } });
}

/**
 * Record an admitted session, on its `connect` or on a revalidation of one the ledger has not seen (a relay retrying,
 * or a session admitted before the ledger existed). Its first connect releases its grant's reservation, which its own
 * weight now replaces.
 */
export async function recordAdmission(
  session: ReportedSession,
  admitted: AdmittedSession,
  event: 'connect' | 'revalidate'
): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  const now = new Date(environment.clock());
  await touchNode(db, session.node, now);
  await db
    .insert(moqSessions)
    .values({
      node: session.node,
      id: session.id,
      grantId: admitted.grantId,
      namespace: admitted.tenant?.namespace,
      organisation: admitted.tenant?.organisation,
      subject: admitted.subject,
      path: session.path,
      transport: session.transport,
      kind: admitted.kind,
      weightKbps: admitted.weightKbps,
      connectedAt: now,
      lastSeenAt: now
    })
    .onConflictDoUpdate({
      target: [moqSessions.node, moqSessions.id],
      set: event === 'revalidate' ? { lastSeenAt: now } : { lastSeenAt: now, weightKbps: admitted.weightKbps }
    });
  if (admitted.grantId !== undefined) {
    await db.update(grants).set({ moqReservedUntil: null }).where(eq(grants.id, admitted.grantId));
  }
}

/** The session is still running: a credential attached to it was admitted or revalidated. */
async function touchSession(db: Queryable, session: ReportedSession, at: Date): Promise<void> {
  await db
    .update(moqSessions)
    .set({ lastSeenAt: at })
    .where(and(eq(moqSessions.node, session.node), eq(moqSessions.id, session.id), isNull(moqSessions.endedAt)));
}

/**
 * Join the attached grant's chain (lineage) to the chain of the session it renews, so revoking any link revokes all of
 * them. Every grant on the attached grant's chain moves with it: a credential presented on two sessions joins both.
 */
async function joinLineage(db: Queryable, session: ReportedSession, grantId: string): Promise<void> {
  const sessionGrants = alias(grants, 'session_grants');
  const [chains] = await db
    .select({ session: sessionGrants.lineage, attached: grants.lineage })
    .from(moqSessions)
    .innerJoin(sessionGrants, eq(sessionGrants.id, moqSessions.grantId))
    .innerJoin(grants, eq(grants.id, grantId))
    .where(and(eq(moqSessions.node, session.node), eq(moqSessions.id, session.id)))
    .limit(1);
  if (chains === undefined || chains.session === chains.attached) return;
  await db.update(grants).set({ lineage: chains.session }).where(eq(grants.lineage, chains.attached));
}

/**
 * Record a credential attached to a running session in band, on its `attach` or on a revalidation of one the ledger
 * has not seen. It adds no weight (the session already carries its own), its grant's reservation is released here as a
 * connect releases its own (the session it joins is already counted), and its grant joins the session's chain.
 */
export async function recordAttachment(session: ReportedSession, auth: string, grantId: string): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  const now = new Date(environment.clock());
  await touchNode(db, session.node, now);
  await db.transaction(async tx => {
    await tx
      .insert(moqSessionCredentials)
      .values({ node: session.node, sessionId: session.id, auth, grantId, attachedAt: now, lastSeenAt: now })
      .onConflictDoUpdate({
        target: [moqSessionCredentials.node, moqSessionCredentials.sessionId, moqSessionCredentials.auth],
        set: { lastSeenAt: now }
      });
    await tx.update(grants).set({ moqReservedUntil: null }).where(eq(grants.id, grantId));
    await joinLineage(tx, session, grantId);
    await touchSession(tx, session, now);
  });
}

/**
 * An attached credential revalidated: it, and so its session, is still running. Without a grant (a cluster peer's
 * own credential, which the ledger does not keep), only the session is touched.
 */
export async function recordCredentialSeen(session: ReportedSession, auth: string, grantId?: string): Promise<void> {
  if (grantId !== undefined) return recordAttachment(session, auth, grantId);
  const environment = useEnvironment();
  const db = await environment.database();
  const now = new Date(environment.clock());
  await touchNode(db, session.node, now);
  await touchSession(db, session, now);
}

/** Close an attached credential the relay reported ended, once; its session goes on without it. */
export async function recordCredentialEnd(session: ReportedSession, auth: string, reason: string): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  const now = new Date(environment.clock());
  await touchNode(db, session.node, now);
  await db
    .update(moqSessionCredentials)
    .set({ endedAt: now, lastSeenAt: now, endReason: reason })
    .where(
      and(
        eq(moqSessionCredentials.node, session.node),
        eq(moqSessionCredentials.sessionId, session.id),
        eq(moqSessionCredentials.auth, auth),
        isNull(moqSessionCredentials.endedAt)
      )
    );
}

/** Close the credentials still attached to sessions that have ended, with the session's own reason. */
async function closeOrphanedCredentials(db: Queryable, at: Date): Promise<void> {
  const ended = db
    .select({ one: sql`1` })
    .from(moqSessions)
    .where(
      and(
        eq(moqSessions.node, moqSessionCredentials.node),
        eq(moqSessions.id, moqSessionCredentials.sessionId),
        isNotNull(moqSessions.endedAt)
      )
    );
  await db
    .update(moqSessionCredentials)
    .set({
      endedAt: at,
      endReason: sql`(select ${moqSessions.endReason} from ${moqSessions} where ${moqSessions.node} = ${moqSessionCredentials.node} and ${moqSessions.id} = ${moqSessionCredentials.sessionId})`
    })
    .where(and(isNull(moqSessionCredentials.endedAt), exists(ended)));
}

/**
 * Close a session the relay reported ended, once: a repeated `end` changes nothing. What it moved and how long it was
 * admitted are added to its tenant's usage for the month it ended in.
 */
export async function recordEnd(session: ReportedSession, ended: EndedSession): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  const now = new Date(environment.clock());
  await touchNode(db, session.node, now);
  await db.transaction(async tx => {
    const [closed] = await tx
      .update(moqSessions)
      .set({
        endedAt: now,
        lastSeenAt: now,
        endReason: ended.reason,
        durationSeconds: ended.durationSeconds,
        bytesSent: ended.bytesSent,
        bytesReceived: ended.bytesReceived
      })
      .where(and(eq(moqSessions.node, session.node), eq(moqSessions.id, session.id), isNull(moqSessions.endedAt)))
      .returning({ namespace: moqSessions.namespace, organisation: moqSessions.organisation });
    // The session's end ends every credential attached to it.
    if (closed) await closeOrphanedCredentials(tx, now);
    if (!closed?.namespace || !closed.organisation) return;
    await tx
      .insert(usage)
      .values({
        namespace: closed.namespace,
        organisation: closed.organisation,
        period: periodOf(now),
        bytesSent: ended.bytesSent,
        bytesReceived: ended.bytesReceived,
        sessionSeconds: ended.durationSeconds,
        sessions: 1
      })
      .onConflictDoUpdate({
        target: [usage.namespace, usage.organisation, usage.period],
        set: {
          bytesSent: sql`${usage.bytesSent} + excluded.bytes_sent`,
          bytesReceived: sql`${usage.bytesReceived} + excluded.bytes_received`,
          sessionSeconds: sql`${usage.sessionSeconds} + excluded.session_seconds`,
          sessions: sql`${usage.sessions} + 1`
        }
      });
  });
}

/** How long after a session stops revalidating it is closed as `lost`, if its relay never reports its end. */
const LOST_AFTER_SILENCES = 4;

/**
 * Close sessions that stopped revalidating long ago as `lost`, with the credentials still attached to them and without
 * usage (their relay never said what they moved), and mark their relays silent if nothing else has been heard from them since. Run by the scheduled handler.
 */
export async function sweepLostSessions(): Promise<number> {
  const environment = useEnvironment();
  const db = await environment.database();
  const now = environment.clock();
  const cutoff = new Date(now - environment.variables.MOQ_SILENCE_SECONDS * 1000 * LOST_AFTER_SILENCES);
  const silence = new Date(now - environment.variables.MOQ_SILENCE_SECONDS * 1000);
  return db.transaction(async tx => {
    const lost = await tx
      .update(moqSessions)
      .set({ endedAt: new Date(now), endReason: 'lost' })
      .where(and(isNull(moqSessions.endedAt), lt(moqSessions.lastSeenAt, cutoff)))
      .returning({ node: moqSessions.node });
    if (lost.length > 0) await closeOrphanedCredentials(tx, new Date(now));
    const nodes = [...new Set(lost.map(session => session.node))];
    for (const node of nodes) {
      await tx
        .update(relayNodes)
        .set({ silentSince: sql`coalesce(${relayNodes.silentSince}, ${relayNodes.lastSeenAt})` })
        .where(and(eq(relayNodes.node, node), lt(relayNodes.lastSeenAt, silence)));
    }
    return lost.length;
  });
}
