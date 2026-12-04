import { infiniteQueryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  AdminGrantListInput,
  AdminGrantListOutput,
  AdminGrantRevokeMatchingInput
} from '@conservationtv/controlplane-sdk';

import { adminApi } from '@/lib/api';

export type Grant = AdminGrantListOutput['grants'][number];
export type GrantStatus = NonNullable<AdminGrantListInput['status']>;
/** What the grants list is filtered by: everything it takes but the page. */
export type GrantFilter = Omit<AdminGrantListInput, 'before' | 'limit'>;

/** How many grants a page holds. */
const PAGE_SIZE = 50;

/**
 * Grant audit records, newest first, a page at a time: each next page is the grants issued before the last one read.
 * A page shorter than PAGE_SIZE is the last.
 */
export const grantListQueryOptions = (filter: GrantFilter) =>
  infiniteQueryOptions({
    queryKey: ['grants', 'list', filter] as const,
    queryFn: async context => {
      const api = adminApi();
      const result = await api.admin.grants.list.v1({ ...filter, before: context.pageParam, limit: PAGE_SIZE });
      if (result instanceof Error) throw result;
      return result.grants;
    },
    // SAFETY: widens the first page's cursor (none) to the type every later one has, a grant ID.
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: Grant[]) => (page.length < PAGE_SIZE ? undefined : page.at(-1)?.id)
  });

/** Revoke one grant: its Iroh lease stops admitting at once, its MoQ sessions close at their next revalidation. */
export function useRevokeGrant() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const api = adminApi();
      const result = await api.admin.grants.revoke.v1({ id });
      if (result instanceof Error) throw result;
      return result.revoked;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['grants'] })
  });
}

/** Revoke every unrevoked grant in a namespace for a subject and/or organisation. Answers how many were. */
export function useRevokeMatchingGrants() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (target: AdminGrantRevokeMatchingInput) => {
      const api = adminApi();
      const result = await api.admin.grants.revokeMatching.v1(target);
      if (result instanceof Error) throw result;
      return result.revoked;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['grants'] })
  });
}
