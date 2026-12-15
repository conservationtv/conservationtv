import { useAccess, trustedTransaction } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import { usePrincipal, type RequestPrincipal } from '../middleware/principal.ts';
import { useRequestRecord, type RequestRecord } from '../requests/record.ts';
import { organisations } from '../db/schemas/organisations.ts';
import { allOf, satisfies, type PermissionRequirement, type Permissions } from './requirement.ts';
import { isPermission, type Permission } from './vocabulary.ts';

// What the caller may do in an organisation, read once per request (one query, `permissionsAt`) and kept for the rest
// of it: the operation's own requirement is checked against it as soon as the caller is authenticated
// (`enforceRequirement`, from `requirePrincipal` and `requireDevice`), and code that decides something from a
// permission partway through asks the same set (`can`).

/** Everything a principal may do in one organisation, as the client's `organisations.access.get` reads it. */
export interface HeldPermissions {
  permissions: ReadonlySet<Permission>;
  /** When the set next changes by time alone (a grant expiring, or one starting); null if none is time-limited. */
  changesAt: Date | null;
}

/** Read what `principal` may do in the organisation, in a trusted transaction of its own. */
export async function readPermissions(principal: RequestPrincipal, organisationId: string): Promise<HeldPermissions> {
  const answer = await trustedTransaction(
    () => {
      const access = useAccess();
      return access.permissionsAt({ principal, scope: organisations.$access.scope.at(organisationId) });
    },
    { name: 'permissions.read' }
  );
  const permissions = new Set<Permission>();
  for (const [resource, actions] of Object.entries(answer.permissions))
    for (const action of actions) {
      const permission = `${resource}.${action}`;
      if (isPermission(permission)) permissions.add(permission);
    }
  return { permissions, changesAt: answer.changesAt };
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
async function enforce(organisationId: string, requirement: PermissionRequirement) {
  const { permissions } = await heldPermissions(organisationId);
  if (permissions.size === 0) throw new ApiFailure('not_found');
  if (!satisfies(permissions, requirement)) throw new ApiFailure('forbidden');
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
 * Whether the request's principal holds every one of `permissions` in the organisation: for a decision that depends on
 * the request, which an operation's declared requirement cannot express.
 */
export async function can(organisationId: string, ...permissions: Permissions): Promise<boolean> {
  const { permissions: held } = await heldPermissions(organisationId);
  return satisfies(held, allOf(...permissions));
}
