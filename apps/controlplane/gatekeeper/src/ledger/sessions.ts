import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { grants, moqSessions, relayNodes, usage } from '../db/schema.ts';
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
 * Close sessions that stopped revalidating long ago as `lost`, without usage (their relay never said what they moved),
 * and mark their relays silent if nothing else has been heard from them since. Run by the scheduled handler.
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
