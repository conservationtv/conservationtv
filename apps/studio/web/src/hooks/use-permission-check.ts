import { useSuspenseQuery } from '@tanstack/react-query';

import { useOrganisationId } from '@/hooks/use-organisation';
import { accessQueryOptions, type Permission } from '@/queries/access';

/** One or more permissions. */
export type Permissions = readonly [Permission, ...Permission[]];

/**
 * Whether the signed-in account holds every one of `permissions` in the organisation this is rendered in:
 * `usePermissionCheck('cameras.edit')`, or `usePermissionCheck('cameras.create', 'devices.create')` for an operation
 * that needs both, as its `x-permissions` say. A lookup in what the organisation layout read as it opened, so it costs
 * no request; it suspends only until that has loaded. Pages offer what it allows; the API decides regardless.
 */
export function usePermissionCheck(...permissions: Permissions): boolean {
  const organisationId = useOrganisationId();
  const accessQuery = useSuspenseQuery({
    ...accessQueryOptions(organisationId),
    select: access => permissions.every(permission => access.permissions.has(permission))
  });
  return accessQuery.data;
}
