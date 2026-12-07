import { and, eq, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import {
  alertDeliveries,
  alertDestinations,
  alertDestinationTargets,
  alertIncidents,
  organisations
} from '../db/schema.ts';
import { trustedTransaction, useDB } from '../db/transaction.ts';
import { useEnvironment } from '../env/env.ts';
import { readOrganisationStatus } from '../health/read-status.ts';
import {
  failingOf,
  networkOf,
  nextCheckOf,
  reaches,
  reconcileIncidents,
  type UnresolvedIncident
} from './incidents.ts';
import {
  type AlertEvent,
  type AlertIncident,
  type AlertOrganisation,
  DeliveryFailure,
  sendAlert
} from './notifiers.tsx';

// Checking an organisation's alerts, as its health object does whenever one of its subjects changes, goes quiet or
// comes back, and when a check says it is next due (src/health/organisation-host.ts), all as trusted code: its status is worked out as `organisations.status.get` does, its incidents brought up to date with
// what is failing now (src/alerts/incidents.ts), each open incident given a delivery to every enabled destination it
// reaches (by network), and every delivery that is behind its incident sent. A delivery that fails is tried again
// later, and given up after a few hours; the destination says why meanwhile.
//
// Level-triggered: a check reads everything afresh, so a missed or repeated one is harmless, and one that fails
// part-way is put right by the next. An organisation with no enabled destination and no incident is not checked.

/** Tries a delivery gets before it is given up. With `retryDelay`'s doubling, about three hours. */
const MAX_ATTEMPTS = 9;
/** How long resolved incidents are kept, for the studio's list. */
const KEEP_RESOLVED_MS = 30 * 24 * 60 * 60 * 1000;

/** How long to wait after the `attempts`th failure: a minute, doubling, at most an hour. */
function retryDelay(attempts: number, asked: number | undefined): number {
  const doubling = Math.min(60_000 * 2 ** (attempts - 1), 60 * 60_000);
  // A destination asking for longer than the longest wait is waited on for that long.
  return Math.max(doubling, Math.min(asked ?? 0, 60 * 60_000));
}

/**
 * What a check came to: when to check again regardless of what changes (to open or resolve an incident, keep a failing
 * one up to date, or try a delivery again); undefined when only a change needs checking.
 */
export interface Checked {
  again?: number;
}

/** Check the organisation's alerts. Throws when its status cannot be read; a delivery's failure is kept, not thrown. */
export async function checkAlerts(organisationId: string): Promise<Checked> {
  const environment = useEnvironment();
  const before = await trustedTransaction(() => watched(organisationId), { name: 'alerts.load' });
  if (before === undefined || !(before.destinations || before.incidents)) return {};

  const { status, topology } = await readOrganisationStatus(organisationId, trustedTransaction);
  const failing = failingOf(status.problems, networkOf(topology));
  const now = new Date(environment.clock());
  await trustedTransaction(() => reconcile(organisationId, failing, now), { name: 'alerts.reconcile' });

  const link = new URL(`/organisations/${organisationId}`, environment.variables.WEB_ORIGINS[0]).href;
  const organisation = { id: organisationId, name: before.name };
  const due = await trustedTransaction(() => behindDeliveries(organisationId, now), { name: 'alerts.due' });
  // Each destination's alerts in order, so a Discord message is edited after it is posted; destinations side by side.
  const byDestination = Map.groupBy(due, delivery => delivery.destinationId);
  await Promise.all(
    [...byDestination.values()].map(async deliveries => {
      for (const delivery of deliveries) await deliver(delivery, organisation, link);
    })
  );

  const next = await trustedTransaction(() => nextDue(organisationId, now), { name: 'alerts.next' });
  return next === undefined ? {} : { again: next };
}

/** When the next check is due regardless of what changes: for an incident (`nextCheckOf`), or a delivery's retry. */
async function nextDue(organisationId: string, now: Date): Promise<number | undefined> {
  const db = useDB({ trusted: true });
  const unresolved = await unresolvedIncidents(organisationId);
  const [retry] = await db
    .select({ at: sql<Date | null>`min(${alertDeliveries.nextAttemptAt})`.mapWith(alertDeliveries.nextAttemptAt) })
    .from(alertDeliveries)
    .innerJoin(alertIncidents, eq(alertIncidents.id, alertDeliveries.incidentId))
    .innerJoin(alertDestinations, eq(alertDestinations.id, alertDeliveries.destinationId))
    .where(and(eq(alertDeliveries.organisationId, organisationId), behind));
  const times = [nextCheckOf(unresolved, now), retry?.at?.getTime()].filter(time => time !== undefined);
  return times.length === 0 ? undefined : Math.min(...times);
}

/** The organisation's incidents not yet resolved, as the reconciliation reads them. */
async function unresolvedIncidents(organisationId: string): Promise<UnresolvedIncident[]> {
  const db = useDB({ trusted: true });
  const rows = await db
    .select({
      id: alertIncidents.id,
      subjectId: alertIncidents.subjectId,
      state: alertIncidents.state,
      affects: alertIncidents.affects,
      firstSeenAt: alertIncidents.firstSeenAt,
      wellSince: alertIncidents.wellSince
    })
    .from(alertIncidents)
    .where(and(eq(alertIncidents.organisationId, organisationId), ne(alertIncidents.state, 'resolved')));
  // SAFETY: the query reads only incidents that are not resolved.
  return rows as UnresolvedIncident[];
}

/** A delivery behind its incident, to an enabled destination, and not of a pending incident: one with more to say. */
const behind = and(
  eq(alertDestinations.enabled, true),
  ne(alertIncidents.state, 'pending'),
  or(isNull(alertDeliveries.deliveredRevision), lt(alertDeliveries.deliveredRevision, alertIncidents.revision))
);

/** The organisation's name, whether it has an enabled destination, and an incident not resolved; undefined once it is gone. */
async function watched(organisationId: string) {
  const db = useDB({ trusted: true });
  const [organisation] = await db
    .select({ name: organisations.name })
    .from(organisations)
    .where(eq(organisations.id, organisationId));
  if (organisation === undefined) return undefined;
  const [destination] = await db
    .select({ id: alertDestinations.id })
    .from(alertDestinations)
    .where(and(eq(alertDestinations.organisationId, organisationId), eq(alertDestinations.enabled, true)))
    .limit(1);
  const [incident] = await db
    .select({ id: alertIncidents.id })
    .from(alertIncidents)
    .where(and(eq(alertIncidents.organisationId, organisationId), ne(alertIncidents.state, 'resolved')))
    .limit(1);
  return { name: organisation.name, destinations: destination !== undefined, incidents: incident !== undefined };
}

/**
 * Bring the incidents up to date with what is failing, then give each open one a delivery to every enabled destination
 * it reaches that it has none to yet: one added while the incident is open is told of it too.
 */
async function reconcile(organisationId: string, failing: ReturnType<typeof failingOf>, now: Date) {
  const db = useDB({ trusted: true });
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`alerts/${organisationId}`}, 0))`);
  const unresolved = await unresolvedIncidents(organisationId);
  const changes = reconcileIncidents(unresolved, failing, now);
  for (const change of changes) {
    // Each change is one write: a pending incident added, one refreshed (opened and revised as it says), a pending
    // one forgotten, one found well, or one resolved.
    switch (change.type) {
      case 'begin': {
        const { subjectId, kind, name, networkId, reasons, affects } = change.failing;
        await db.insert(alertIncidents).values({
          organisationId,
          subjectId,
          kind,
          name,
          networkId,
          state: 'pending',
          reasons,
          affects,
          firstSeenAt: now,
          lastSeenAt: now
        });
        break;
      }
      case 'refresh': {
        const { kind, name, networkId, reasons, affects } = change.failing;
        const values: PgUpdateSetSource<typeof alertIncidents> = { kind, name, networkId, reasons, affects };
        values.lastSeenAt = now;
        values.wellSince = null;
        if (change.open) {
          values.state = 'open';
          values.openedAt = now;
        }
        if (change.revise) values.revision = sql`${alertIncidents.revision} + 1`;
        await db.update(alertIncidents).set(values).where(eq(alertIncidents.id, change.id));
        break;
      }
      case 'drop':
        await db.delete(alertIncidents).where(eq(alertIncidents.id, change.id));
        break;
      case 'recover':
        await db.update(alertIncidents).set({ wellSince: now }).where(eq(alertIncidents.id, change.id));
        break;
      case 'resolve':
        await db
          .update(alertIncidents)
          .set({ state: 'resolved', resolvedAt: now, revision: sql`${alertIncidents.revision} + 1` })
          .where(eq(alertIncidents.id, change.id));
        break;
    }
  }

  const open = await db
    .select({ id: alertIncidents.id, networkId: alertIncidents.networkId })
    .from(alertIncidents)
    .where(and(eq(alertIncidents.organisationId, organisationId), eq(alertIncidents.state, 'open')));
  const destinations = await db
    .select({ id: alertDestinations.id, networkIds: alertDestinations.networkIds })
    .from(alertDestinations)
    .where(and(eq(alertDestinations.organisationId, organisationId), eq(alertDestinations.enabled, true)));
  const deliveries = open.flatMap(incident =>
    destinations
      .filter(destination => reaches(destination.networkIds, incident.networkId))
      .map(destination => ({
        organisationId,
        incidentId: incident.id,
        destinationId: destination.id,
        // Due now, by the check's own clock, so the check that adds it sends it.
        nextAttemptAt: now
      }))
  );
  if (deliveries.length > 0) await db.insert(alertDeliveries).values(deliveries).onConflictDoNothing();

  const forgotten = new Date(now.getTime() - KEEP_RESOLVED_MS);
  await db
    .delete(alertIncidents)
    .where(
      and(
        eq(alertIncidents.organisationId, organisationId),
        eq(alertIncidents.state, 'resolved'),
        lt(alertIncidents.resolvedAt, forgotten)
      )
    );
}

/** The deliveries behind their incidents and due to be tried, with where each reaches. */
async function behindDeliveries(organisationId: string, now: Date) {
  const db = useDB({ trusted: true });
  return db
    .select({
      incidentId: alertDeliveries.incidentId,
      destinationId: alertDeliveries.destinationId,
      deliveredRevision: alertDeliveries.deliveredRevision,
      opened: alertDeliveries.opened,
      remoteId: alertDeliveries.remoteId,
      attempts: alertDeliveries.attempts,
      target: alertDestinationTargets.target,
      incident: {
        id: alertIncidents.id,
        subjectId: alertIncidents.subjectId,
        kind: alertIncidents.kind,
        name: alertIncidents.name,
        networkId: alertIncidents.networkId,
        state: alertIncidents.state,
        reasons: alertIncidents.reasons,
        affects: alertIncidents.affects,
        revision: alertIncidents.revision,
        openedAt: alertIncidents.openedAt,
        resolvedAt: alertIncidents.resolvedAt
      }
    })
    .from(alertDeliveries)
    .innerJoin(alertIncidents, eq(alertIncidents.id, alertDeliveries.incidentId))
    .innerJoin(alertDestinations, eq(alertDestinations.id, alertDeliveries.destinationId))
    .innerJoin(alertDestinationTargets, eq(alertDestinationTargets.destinationId, alertDeliveries.destinationId))
    .where(and(eq(alertDeliveries.organisationId, organisationId), behind, lte(alertDeliveries.nextAttemptAt, now)))
    .orderBy(alertDeliveries.incidentId);
}

type DueDelivery = Awaited<ReturnType<typeof behindDeliveries>>[number];

/**
 * What a delivery is to say: an incident's opening until that has reached the destination, its resolution once it is
 * resolved, and otherwise a change. Undefined when there is nothing to say: an incident that resolved before its
 * opening ever reached it, which then never will.
 */
function eventOf({ opened, incident }: DueDelivery): AlertEvent | undefined {
  const resolved = incident.state === 'resolved';
  if (!opened) return resolved ? undefined : 'opened';
  return resolved ? 'resolved' : 'updated';
}

/** Send one delivery and keep what came of it. Never throws: a failure is kept, and tried again later. */
async function deliver(delivery: DueDelivery, organisation: AlertOrganisation, link: string) {
  const environment = useEnvironment();
  const { incidentId, destinationId, incident } = delivery;
  const event = eventOf(delivery);
  const settle = (values: Partial<typeof alertDeliveries.$inferInsert>) =>
    trustedTransaction(
      async () => {
        const db = useDB({ trusted: true });
        await db
          .update(alertDeliveries)
          .set({ ...values, updatedAt: new Date(environment.clock()) })
          .where(and(eq(alertDeliveries.incidentId, incidentId), eq(alertDeliveries.destinationId, destinationId)));
      },
      { name: 'alerts.delivered' }
    );
  if (event === undefined || incident.openedAt === null) {
    await settle({ deliveredRevision: incident.revision });
    return;
  }
  // SAFETY: due deliveries are never of pending incidents (`dueDeliveries`), so the state is open or resolved.
  const alerted: AlertIncident = {
    ...incident,
    state: incident.state as AlertIncident['state'],
    openedAt: incident.openedAt
  };
  try {
    const sent = await sendAlert(
      delivery.target,
      { event, organisation, incident: alerted, link },
      delivery.remoteId,
      environment.mail
    );
    const remoteId = sent === 'skipped' ? delivery.remoteId : (sent.remoteId ?? delivery.remoteId);
    await settle({ deliveredRevision: incident.revision, opened: true, remoteId, attempts: 0, lastError: null });
    if (sent !== 'skipped')
      await noteDestination(destinationId, { lastDeliveredAt: new Date(environment.clock()), lastError: null });
  } catch (error) {
    const attempts = delivery.attempts + 1;
    const reason = error instanceof DeliveryFailure ? error.message : `Could not send: ${String(error)}`;
    const retryAfterMs = error instanceof DeliveryFailure ? error.retryAfterMs : undefined;
    console.warn(JSON.stringify({ event: 'alert_delivery_failed', incidentId, destinationId, attempts, reason }));
    // Given up, it waits for the incident's next revision, which tries again from the opening if that never arrived.
    const givenUp = attempts >= MAX_ATTEMPTS;
    const nextAttemptAt = new Date(environment.clock() + retryDelay(attempts, retryAfterMs));
    await settle(
      givenUp
        ? { deliveredRevision: incident.revision, attempts: 0, lastError: `Gave up after ${attempts} tries: ${reason}` }
        : { attempts, nextAttemptAt, lastError: reason }
    );
    await noteDestination(destinationId, { lastError: reason });
  }
}

/** How a destination's last delivery went: when it was delivered, if it was, and why not, if it wasn't. */
interface DestinationNote {
  lastDeliveredAt?: Date;
  lastError: string | null;
}

/** Keep on the destination how its last delivery went. */
async function noteDestination(destinationId: string, values: DestinationNote) {
  await trustedTransaction(
    async () => {
      const db = useDB({ trusted: true });
      await db.update(alertDestinations).set(values).where(eq(alertDestinations.id, destinationId));
    },
    { name: 'alerts.destination' }
  );
}
