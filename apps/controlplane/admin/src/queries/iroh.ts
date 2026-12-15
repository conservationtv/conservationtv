import { queryOptions } from '@tanstack/react-query';
import type { AdminIrohListOutput } from '@conservationtv/controlplane-sdk';

import { adminApi } from '@/lib/api';

export type Iroh = AdminIrohListOutput;
export type IrohRelay = Iroh['relays'][number];

/** The Iroh relays: the one in use and those standing by, with what each carries: read again every 10 seconds. */
export const irohQueryOptions = () =>
  queryOptions({
    queryKey: ['iroh', 'list'] as const,
    queryFn: async () => {
      const api = adminApi();
      const result = await api.admin.iroh.list.v1();
      if (result instanceof Error) throw result;
      return result;
    },
    refetchInterval: 10_000
  });
