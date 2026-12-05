import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  AdminQuotaDeleteInput,
  AdminQuotaListInput,
  AdminQuotaListOutput,
  AdminQuotaSetInput
} from '@conservationtv/controlplane-sdk';

import { adminApi } from '@/lib/api';

export type Quota = AdminQuotaListOutput['quotas'][number];

/** Each organisation's limits, with what counts against them now. An organisation without one is unlimited. */
export const quotaListQueryOptions = (filter: AdminQuotaListInput) =>
  queryOptions({
    queryKey: ['quotas', 'list', filter] as const,
    queryFn: async () => {
      const api = adminApi();
      const result = await api.admin.quotas.list.v1(filter);
      if (result instanceof Error) throw result;
      return result.quotas;
    }
  });

/** Set an organisation's limits (null is unlimited): new sessions at once, live ones at their next revalidation. */
export function useSetQuota() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: AdminQuotaSetInput) => {
      const api = adminApi();
      const result = await api.admin.quotas.set.v1(input);
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['quotas'] })
  });
}

/** Remove an organisation's limits, leaving it unlimited. */
export function useDeleteQuota() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (tenant: AdminQuotaDeleteInput) => {
      const api = adminApi();
      const result = await api.admin.quotas.delete.v1(tenant);
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['quotas'] })
  });
}
