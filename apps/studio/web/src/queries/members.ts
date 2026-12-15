import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type { InvitationCreateParams, MemberUpdateSelfParams } from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';
import { accessQueryOptions } from '@/queries/access';

// Who is in an organisation, what each may do there, and who has been asked to join
// (apps/studio/api/src/routes/organisations.ts). Every member reads the directory; administrators change it.

/** The organisation's members, longest-standing first, each with the roles they hold there. */
export const memberListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['members', organisationId, 'list'] as const,
    queryFn: async () => {
      const result = await api.organisations.members.list.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.members;
    }
  });

/** The organisation's open invitations. Administrators only: anyone else is refused. */
export const organisationInvitationListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['members', organisationId, 'invitations'] as const,
    queryFn: async () => {
      const result = await api.organisations.invitations.list.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.invitations;
    }
  });

/** Change the name the signed-in account goes by in this organisation. */
export function useUpdateOwnMembership(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (changes: Omit<MemberUpdateSelfParams, 'id'>) => {
      const result = await api.organisations.members.updateSelf.v1({ id: organisationId, ...changes });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['members', organisationId] })
  });
}

/** Make a member an administrator. */
export function useGrantAdmin(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) => {
      const result = await api.organisations.members.grantAdmin.v1({ id: organisationId, userId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['members', organisationId] }),
        client.invalidateQueries({ queryKey: accessQueryOptions(organisationId).queryKey })
      ])
  });
}

/** Stop a member being an administrator. Refused for the last one. */
export function useRevokeAdmin(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) => {
      const result = await api.organisations.members.revokeAdmin.v1({ id: organisationId, userId });
      if (result instanceof Error) throw result;
    },
    // The signed-in account's own roles come with its organisations.
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['members', organisationId] }),
        client.invalidateQueries({ queryKey: ['organisations', 'list'] }),
        // What the signed-in account may do changes if the role was its own.
        client.invalidateQueries({ queryKey: accessQueryOptions(organisationId).queryKey })
      ])
  });
}

/** Let a member go live, without making them an administrator. */
export function useGrantPublisher(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) => {
      const result = await api.organisations.members.grantPublisher.v1({ id: organisationId, userId });
      if (result instanceof Error) throw result;
    },
    // The signed-in account's own roles come with its organisations.
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['members', organisationId] }),
        client.invalidateQueries({ queryKey: ['organisations', 'list'] }),
        // What the signed-in account may do changes if the role was its own.
        client.invalidateQueries({ queryKey: accessQueryOptions(organisationId).queryKey })
      ])
  });
}

/** Stop a member going live, as they were let on their own: an administrator keeps it. */
export function useRevokePublisher(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) => {
      const result = await api.organisations.members.revokePublisher.v1({ id: organisationId, userId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['members', organisationId] }),
        client.invalidateQueries({ queryKey: ['organisations', 'list'] }),
        // What the signed-in account may do changes if the role was its own.
        client.invalidateQueries({ queryKey: accessQueryOptions(organisationId).queryKey })
      ])
  });
}

/** Remove a member; `me` is the signed-in account leaving. Refused for the last administrator. */
export function useRemoveMember(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) => {
      const result = await api.organisations.members.remove.v1({ id: organisationId, userId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['members', organisationId] }),
        client.invalidateQueries({ queryKey: ['organisations', 'list'] }),
        // What the signed-in account may do changes if the role was its own.
        client.invalidateQueries({ queryKey: accessQueryOptions(organisationId).queryKey })
      ])
  });
}

/** Invite someone by email (they are sent a link) or an existing account by its ID. */
export function useCreateInvitation(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (invitation: Omit<InvitationCreateParams, 'id'>) => {
      const result = await api.organisations.invitations.create.v1({ id: organisationId, ...invitation });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['members', organisationId, 'invitations'] })
  });
}

/** Withdraw an open invitation. */
export function useCancelInvitation(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (invitationId: string) => {
      const result = await api.organisations.invitations.cancel.v1({ id: organisationId, invitationId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['members', organisationId, 'invitations'] })
  });
}
