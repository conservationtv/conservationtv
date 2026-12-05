import { queryOptions } from '@tanstack/react-query';
import type { AdminUsageGetInput, AdminUsageGetOutput } from '@conservationtv/controlplane-sdk';

import { adminApi } from '@/lib/api';

export type OrganisationUsage = AdminUsageGetOutput['organisations'][number];

/** Bytes, minutes and sessions per organisation for a calendar month (UTC), from the sessions that ended in it. */
export const usageQueryOptions = (filter: AdminUsageGetInput) =>
  queryOptions({
    queryKey: ['usage', filter] as const,
    queryFn: async () => {
      const api = adminApi();
      const result = await api.admin.usage.get.v1(filter);
      if (result instanceof Error) throw result;
      return result;
    }
  });
