import { queryOptions } from '@tanstack/react-query';
import type { Access } from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';

/** One thing the signed-in account may do in an organisation: `cameras.edit`, `cameras.operate`. */
export type Permission = Access['permissions'][number];

/** Whether a query is one organisation's access, for invalidating every organisation's at once. */
export function isAccessQuery(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === 'organisations' && queryKey[2] === 'access';
}

/**
 * What the signed-in account may do in the organisation, read once as it opens (the organisation layout starts it) and
 * then checked without asking again (`usePermissionCheck`). It stays fresh until a time-limited role it depends on
 * starts or ends (`changesAt`), and is read again after the account's roles change or the API refuses something
 * (src/lib/query-client.ts), whichever comes first.
 */
export const accessQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['organisations', organisationId, 'access'],
    queryFn: async () => {
      const result = await api.organisations.access.get.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return { permissions: new Set<Permission>(result.permissions), changesAt: result.changesAt };
    },
    staleTime: query => {
      const changesAt = query.state.data?.changesAt;
      if (!changesAt) return Infinity;
      return Math.max(0, Date.parse(changesAt) - Date.now());
    }
  });
