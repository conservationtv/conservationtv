import { queryOptions } from '@tanstack/react-query';

import { api } from '@/lib/api';

export const topologyQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['topology', organisationId] as const,
    queryFn: async () => {
      const result = await api.organisations.topology.get.v2({ id: organisationId });
      if (result instanceof Error) throw result;
      return result;
    },
    refetchInterval: 30_000
  });
