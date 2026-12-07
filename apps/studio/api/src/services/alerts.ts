import { and, desc, eq, gt, inArray, ne, or } from 'drizzle-orm';
import { alertDeliveries, alertDestinations, alertDestinationTargets, alertIncidents, networks } from '../db/schema.ts';
import { useDB } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import { type AlertTarget, type AlertTargetInput, targetOf } from '../alerts/kinds.ts';
import { checkImmutable } from '../topology/immutable.ts';
import { unchanged } from '../topology/transaction.ts';

// An organisation's alert destinations, and its incidents (src/alerts). Members read the destinations and incidents;
// administrators manage the destinations and alone read where each reaches: a destination read by a member has no
// `target`. Writes the principal may not make reach no rows rather than fail, so each write checks what it left behind.

export interface NewAlertDestination {
  name: string;
  enabled: boolean;
  networkIds: string[] | null;
  target: AlertTargetInput;
}

export interface AlertDestinationChanges {
  name?: string;
  enabled?: boolean;
  networkIds?: string[] | null;
  target?: AlertTargetInput;
}

const DESTINATION_COLUMNS = {
  id: alertDestinations.id,
  kind: alertDestinations.kind,
  name: alertDestinations.name,
  enabled: alertDestinations.enabled,
  networkIds: alertDestinations.networkIds,
  lastDeliveredAt: alertDestinations.lastDeliveredAt,
  lastError: alertDestinations.lastError,
  createdAt: alertDestinations.createdAt
};

/** The organisation's destinations, oldest first. */
export function listAlertDestinations(organisationId: string) {
  const db = useDB();
  return db
    .select(DESTINATION_COLUMNS)
    .from(alertDestinations)
    .where(eq(alertDestinations.organisationId, organisationId))
    .orderBy(alertDestinations.id);
}

/** The destination, if it is visible, with where it reaches when the principal may read that (null otherwise). */
export async function getAlertDestination(organisationId: string, destinationId: string) {
  const db = useDB();
  const [row] = await db
    .select({ ...DESTINATION_COLUMNS, target: alertDestinationTargets.target })
    .from(alertDestinations)
    .leftJoin(alertDestinationTargets, eq(alertDestinationTargets.destinationId, alertDestinations.id))
    .where(and(eq(alertDestinations.organisationId, organisationId), eq(alertDestinations.id, destinationId)));
  return row;
}

/** Where the destination reaches, if the principal may read it. */
export async function readAlertTarget(organisationId: string, destinationId: string) {
  const db = useDB();
  const [row] = await db
    .select({ target: alertDestinationTargets.target })
    .from(alertDestinationTargets)
    .where(
      and(
        eq(alertDestinationTargets.organisationId, organisationId),
        eq(alertDestinationTargets.destinationId, destinationId)
      )
    );
  return row?.target;
}

/** Refuse networks the organisation doesn't have (or the principal can't see): `invalid_reference`. */
async function checkNetworks(organisationId: string, networkIds: readonly string[] | null | undefined) {
  if (networkIds === null || networkIds === undefined || networkIds.length === 0) return;
  const db = useDB();
  const found = await db
    .select({ id: networks.id })
    .from(networks)
    .where(and(eq(networks.organisationId, organisationId), inArray(networks.id, [...networkIds])));
  if (found.length !== new Set(networkIds).size) throw new ApiFailure('invalid_reference');
}

export async function createAlertDestination(organisationId: string, payload: NewAlertDestination) {
  const db = useDB();
  await checkNetworks(organisationId, payload.networkIds);
  const [destination] = await db
    .insert(alertDestinations)
    .values({
      organisationId,
      kind: payload.target.kind,
      name: payload.name,
      enabled: payload.enabled,
      networkIds: payload.networkIds
    })
    .returning({ id: alertDestinations.id });
  await db
    .insert(alertDestinationTargets)
    .values({ organisationId, destinationId: destination!.id, target: targetOf(payload.target, undefined) });
  return destination!;
}

/**
 * Change the destination: its name, whether it is on, its networks, or where it reaches, which must be of the kind it
 * was made as (`immutable`). `forbidden` or `not_found` when the write reaches no row.
 */
export async function updateAlertDestination(
  organisationId: string,
  destinationId: string,
  changes: AlertDestinationChanges
) {
  const db = useDB();
  await checkNetworks(organisationId, changes.networkIds);
  const { target, ...fields } = changes;
  const which = and(eq(alertDestinations.organisationId, organisationId), eq(alertDestinations.id, destinationId));
  // Only its target changing, the destination itself is written nothing, but must still be there to change.
  const updated =
    Object.keys(fields).length > 0
      ? await db
          .update(alertDestinations)
          .set(fields)
          .where(which)
          .returning({ id: alertDestinations.id, kind: alertDestinations.kind })
      : await db
          .select({ id: alertDestinations.id, kind: alertDestinations.kind })
          .from(alertDestinations)
          .where(which);
  const [destination] = updated;
  if (destination === undefined) throw await unchanged(alertDestinations.id, destinationId);
  // Switched off, it is told nothing more of what it was told of: switched on again, it starts from what is open then.
  if (fields.enabled === false)
    await db
      .delete(alertDeliveries)
      .where(and(eq(alertDeliveries.organisationId, organisationId), eq(alertDeliveries.destinationId, destinationId)));
  if (target === undefined) return;
  checkImmutable(target.kind, destination.kind);
  const previous: AlertTarget | undefined = await readAlertTarget(organisationId, destinationId);
  const kept = await db
    .update(alertDestinationTargets)
    .set({ target: targetOf(target, previous), updatedAt: new Date() })
    .where(
      and(
        eq(alertDestinationTargets.organisationId, organisationId),
        eq(alertDestinationTargets.destinationId, destinationId)
      )
    )
    .returning({ id: alertDestinationTargets.destinationId });
  if (kept.length === 0) throw new ApiFailure('forbidden');
}

/** Delete the destination: `forbidden` or `not_found` when the write reaches no row. */
export async function deleteAlertDestination(organisationId: string, destinationId: string) {
  const db = useDB();
  const deleted = await db
    .delete(alertDestinations)
    .where(and(eq(alertDestinations.organisationId, organisationId), eq(alertDestinations.id, destinationId)))
    .returning({ id: alertDestinations.id });
  if (deleted.length === 0) throw await unchanged(alertDestinations.id, destinationId);
}

/** How many incidents the list reads at most. */
const INCIDENT_LIMIT = 100;

/**
 * The organisation's incidents, newest first: those open, and those resolved since `resolvedSince`. Pending ones,
 * which haven't been failing long enough to open and may never, are left out.
 */
export function listAlertIncidents(organisationId: string, resolvedSince: Date) {
  const db = useDB();
  return db
    .select({
      id: alertIncidents.id,
      subjectId: alertIncidents.subjectId,
      kind: alertIncidents.kind,
      name: alertIncidents.name,
      networkId: alertIncidents.networkId,
      state: alertIncidents.state,
      reasons: alertIncidents.reasons,
      affects: alertIncidents.affects,
      openedAt: alertIncidents.openedAt,
      resolvedAt: alertIncidents.resolvedAt
    })
    .from(alertIncidents)
    .where(
      and(
        eq(alertIncidents.organisationId, organisationId),
        ne(alertIncidents.state, 'pending'),
        or(eq(alertIncidents.state, 'open'), gt(alertIncidents.resolvedAt, resolvedSince))
      )
    )
    .orderBy(desc(alertIncidents.id))
    .limit(INCIDENT_LIMIT);
}
