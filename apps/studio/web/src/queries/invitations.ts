import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type { InvitationAcceptParams, InvitationDeclineParams } from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';

/** The open invitations to the signed-in account, oldest first. */
export const ownInvitationListQueryOptions = () =>
  queryOptions({
    queryKey: ['invitations', 'mine'] as const,
    queryFn: async () => {
      const result = await api.invitations.listMine.v1();
      if (result instanceof Error) throw result;
      return result.invitations;
    }
  });

export const invitationQueryOptions = (invitationId: string) =>
  queryOptions({
    queryKey: ['invitations', 'detail', invitationId] as const,
    queryFn: async () => {
      const result = await api.invitations.get.v1({ id: invitationId });
      if (result instanceof Error) throw result;
      return result;
    }
  });

export function useAcceptInvitation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (acceptance: InvitationAcceptParams) => {
      const result = await api.invitations.accept.v1(acceptance);
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['invitations'] }),
        client.invalidateQueries({ queryKey: ['organisations', 'list'] })
      ])
  });
}

export function useDeclineInvitation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (refusal: InvitationDeclineParams) => {
      const result = await api.invitations.decline.v1(refusal);
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['invitations'] })
  });
}
