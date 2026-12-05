import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  AdminConsumerListOutput,
  AdminConsumerSetInput,
  AdminConsumerUpdateInput
} from '@conservationtv/controlplane-sdk';

import { adminApi } from '@/lib/api';

export type Consumer = AdminConsumerListOutput['consumers'][number];

/** The environment's consumers, by namespace. Their tokens are never returned: gatekeeper keeps only digests. */
export const consumerListQueryOptions = () =>
  queryOptions({
    queryKey: ['consumers', 'list'] as const,
    queryFn: async () => {
      const api = adminApi();
      const result = await api.admin.consumers.list.v1();
      if (result instanceof Error) throw result;
      return result.consumers;
    }
  });

/** Create a consumer, or replace its token: the old one stops working at once. Says whether anything changed. */
export function useSetConsumer() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: AdminConsumerSetInput) => {
      const api = adminApi();
      const result = await api.admin.consumers.set.v1(input);
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['consumers'] })
  });
}

/** Suspend a consumer (its token is refused) or resume it. */
export function useUpdateConsumer() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: AdminConsumerUpdateInput) => {
      const api = adminApi();
      const result = await api.admin.consumers.update.v1(input);
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['consumers'] })
  });
}

/** Remove a consumer: its token stops working; its grants, sessions, usage and quotas are kept. */
export function useDeleteConsumer() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (namespace: string) => {
      const api = adminApi();
      const result = await api.admin.consumers.delete.v1({ namespace });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['consumers'] })
  });
}
