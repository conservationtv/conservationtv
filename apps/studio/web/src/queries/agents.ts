import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type { AgentCreateParams, AgentUpdateParams } from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';

export const agentListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['agents', organisationId, 'list'] as const,
    queryFn: async () => {
      const result = await api.organisations.agents.list.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.agents;
    }
  });

export function useCreateAgent(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (agent: Omit<AgentCreateParams, 'id'>) => {
      const result = await api.organisations.agents.create.v1({ id: organisationId, ...agent });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['agents', organisationId] }),
        client.invalidateQueries({ queryKey: ['devices', organisationId] }),
        client.invalidateQueries({ queryKey: ['networks', organisationId] })
      ])
  });
}

export function useUpdateAgent(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (changes: Omit<AgentUpdateParams, 'id'>) => {
      const result = await api.organisations.agents.update.v1({ id: organisationId, ...changes });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['agents', organisationId] })
  });
}

/** Remove an agent, and its device with it. Refused while it is still relied on. */
export function useDeleteAgent(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (agentId: string) => {
      const result = await api.organisations.agents.delete.v1({ id: organisationId, agentId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['agents', organisationId] });
      void client.invalidateQueries({ queryKey: ['devices', organisationId] });
      void client.invalidateQueries({ queryKey: ['networks', organisationId] });
    }
  });
}
