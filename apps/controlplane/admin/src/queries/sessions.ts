import { queryOptions } from '@tanstack/react-query';
import type { AdminSessionListInput, AdminSessionListOutput } from '@conservationtv/controlplane-sdk';

import { adminApi } from '@/lib/api';

export type Session = AdminSessionListOutput['sessions'][number];

/** The open sessions in the ledger, newest first, by namespace, organisation and node: read again every 10 seconds. */
export const sessionListQueryOptions = (filter: AdminSessionListInput) =>
  queryOptions({
    queryKey: ['sessions', 'list', filter] as const,
    queryFn: async () => {
      const api = adminApi();
      const result = await api.admin.sessions.list.v1(filter);
      if (result instanceof Error) throw result;
      return result.sessions;
    },
    refetchInterval: 10_000
  });
