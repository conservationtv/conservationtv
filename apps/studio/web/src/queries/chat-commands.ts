import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  ChatCommandCreateParams,
  ChatCommandUpdateParams,
  Standard,
  StandardUpdateParams
} from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';

/** The organisation's chat commands, oldest first. */
export const chatCommandListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['chat-commands', organisationId, 'list'] as const,
    queryFn: async () => {
      const result = await api.organisations.chatCommands.list.v2({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.commands;
    }
  });

/** Add a command. Refused when the organisation already has one used by that word. */
export function useCreateChatCommand(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (command: Omit<ChatCommandCreateParams, 'id'>) => {
      const result = await api.organisations.chatCommands.create.v2({ id: organisationId, ...command });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['chat-commands', organisationId] })
  });
}

export function useUpdateChatCommand(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (changes: Omit<ChatCommandUpdateParams, 'id'>) => {
      const result = await api.organisations.chatCommands.update.v2({ id: organisationId, ...changes });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['chat-commands', organisationId] })
  });
}

export function useDeleteChatCommand(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (commandId: string) => {
      const result = await api.organisations.chatCommands.delete.v1({ id: organisationId, commandId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['chat-commands', organisationId] })
  });
}

export type StandardChatCommand = Standard['commands'][number];

export const standardChatCommandListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['chat-commands', organisationId, 'standard'] as const,
    queryFn: async () => {
      const result = await api.organisations.chatCommands.standard.list.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.commands;
    }
  });

export type StandardChatCommandChange = Omit<StandardUpdateParams, 'id'>;

export function useUpdateStandardChatCommand(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (change: StandardChatCommandChange) => {
      const result = await api.organisations.chatCommands.standard.update.v1({ id: organisationId, ...change });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['chat-commands', organisationId, 'standard'] })
  });
}

/** Put a standard command back as it comes: on, for its own audience, resting its own time. */
export function useResetStandardChatCommand(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: StandardChatCommand['name']) => {
      const result = await api.organisations.chatCommands.standard.reset.v1({ id: organisationId, name });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['chat-commands', organisationId, 'standard'] })
  });
}
