import { queryOptions } from '@tanstack/react-query';

import { api } from '@/lib/api';
import { FOLLOWED_REFETCH_MS } from '@/queries/followed';

// An organisation's whole topology in one read (apps/studio/api/src/routes/topology.ts): its lists, its subjects'
// states, and what each of its shows places. What reads it selects what it needs from it: the signal view's system
// (signalSystemOf), say.

/** The organisation's topology. Asked for again whenever its controller says something changed (`useControllerFollow`). */
export const topologyQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['topology', organisationId] as const,
    queryFn: async () => {
      const result = await api.organisations.topology.get.v2({ id: organisationId });
      if (result instanceof Error) throw result;
      return result;
    },
    refetchInterval: FOLLOWED_REFETCH_MS
  });
