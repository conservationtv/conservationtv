import { useAccess, trustedTransaction } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import { usePrincipal, type RequestPrincipal } from '../middleware/principal.ts';
import { useRequestRecord, type RequestRecord } from '../requests/record.ts';
import { organisations } from '../db/schemas/organisations.ts';
import { z } from 'zod';
import { allOf, satisfies, type PermissionRequirement, type Permissions } from './requirement.ts';
import { isPermission, type Permission } from './vocabulary.ts';

// What the caller may do in an organisation, read once per request (one query, `permissionsAt`) and kept for the rest
// of it: the operation's own requirement is checked against it as soon as the caller is authenticated
// (`enforceRequirement`, from `requirePrincipal` and `requireDevice`). A handler that changes who may do what holds
// the organisation's lock while it does, and asks again under it (`requireUnderLock`), so a caller whose access was
// taken away between the two can't commit.

/** Everything a principal may do in one organisation, as the client's `organisations.access.get` reads it. */
export interface HeldPermissions {
  permissions: ReadonlySet<Permission>;
  /** When the set next changes by time alone (a grant expiring, or one starting); null if none is time-limited. */
  changesAt: Date | null;
}

/** An organisation ID as the database takes one: anything else names no organisation. */
const OrganisationIdSchema = z.uuid();

/** Read what `principal` may do in the organisation, in the transaction under way. */
async function permissionsIn(principal: RequestPrincipal, organisationId: string): Promise<HeldPermissions> {
  const access = useAccess();
  const answer = await access.permissionsAt({ principal, scope: organisations.$access.scope.at(organisationId) });
  const permissions = new Set<Permission>();
  for (const [resource, actions] of Object.entries(answer.permissions))
    for (const action of actions) {
      const permission = `${resource}.${action}`;
      if (isPermission(permission)) permissions.add(permission);
    }
  return { permissions, changesAt: answer.changesAt };
}

/**
 * Read what `principal` may do in the organisation, in a trusted transaction of its own. Nothing, for an ID that can't
 * name one.
 */
export async function readPermissions(principal: RequestPrincipal, organisationId: string): Promise<HeldPermissions> {
  if (!OrganisationIdSchema.safeParse(organisationId).success) return { permissions: new Set(), changesAt: null };
  return trustedTransaction(() => permissionsIn(principal, organisationId), { name: 'permissions.read' });
}

/** Each request's reads, by organisation: a request asks again for nothing it has asked already. */
const reads = new WeakMap<RequestRecord, Map<string, Promise<HeldPermissions>>>();

/** What the request's principal may do in the organisation, read once per request. */
export function heldPermissions(organisationId: string): Promise<HeldPermissions> {
  const record = useRequestRecord();
  const principal = usePrincipal();
  let byOrganisation = reads.get(record);
  if (!byOrganisation) {
    byOrganisation = new Map();
    reads.set(record, byOrganisation);
  }
  const key = `${principal.kind}:${principal.id}:${organisationId}`;
  let read = byOrganisation.get(key);
  if (!read) {
    read = readPermissions(principal, organisationId);
    byOrganisation.set(key, read);
  }
  return read;
}

/** Refuse a caller who doesn't meet `requirement`: `not_found` for one with no part in the organisation at all. */
function refuseUnless({ permissions }: HeldPermissions, requirement: PermissionRequirement) {
  if (permissions.size === 0) throw new ApiFailure('not_found');
  if (!satisfies(permissions, requirement)) throw new ApiFailure('forbidden');
}

async function enforce(organisationId: string, requirement: PermissionRequirement) {
  refuseUnless(await heldPermissions(organisationId), requirement);
}

/**
 * Check the operation's declared requirement (`requires`), once the caller is authenticated and before any of its
 * handlers: nothing for an operation that declares none.
 */
export async function enforceRequirement() {
  const record = useRequestRecord();
  const requirement = record.operation?.requires;
  if (!requirement) return;
  // recordOperation refuses a requirement on a path that names no organisation, so there is one here.
  const organisationId = record.organisationId;
  if (organisationId === undefined) throw new Error(`${record.operation?.id} requires permissions in no organisation`);
  await enforce(organisationId, requirement);
}

/**
 * Refuse the request's principal unless it holds every one of `permissions` in the organisation now: read afresh in
 * the transaction under way, which holds the organisation's lock (`lockOrganisation`), for a change to who may do
 * what that must not commit for a caller whose access was taken away since the request was checked.
 */
export async function requireUnderLock(organisationId: string, ...permissions: Permissions): Promise<void> {
  const principal = usePrincipal();
  refuseUnless(await permissionsIn(principal, organisationId), allOf(...permissions));
}
