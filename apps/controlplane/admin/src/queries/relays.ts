import { queryOptions } from '@tanstack/react-query';
import type { AdminRelayListOutput } from '@conservationtv/controlplane-sdk';

import { adminApi } from '@/lib/api';

export type Relay = AdminRelayListOutput['relays'][number];

/** Every relay gatekeeper places on, with its budgets and expected load: read again every 10 seconds. */
export const relayListQueryOptions = () =>
  queryOptions({
    queryKey: ['relays', 'list'] as const,
    queryFn: async () => {
      const api = adminApi();
      const result = await api.admin.relays.list.v1();
      if (result instanceof Error) throw result;
      return result.relays;
    },
    refetchInterval: 10_000
  });
