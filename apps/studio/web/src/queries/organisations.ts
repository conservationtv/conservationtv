import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type { OrganisationCreateParams, SetupGetOutput } from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';
import { FOLLOWED_REFETCH_MS } from '@/queries/followed';

/** The organisations the signed-in account belongs to, oldest first, each with the roles it holds there. */
export const organisationListQueryOptions = () =>
  queryOptions({
    queryKey: ['organisations', 'list'] as const,
    queryFn: async () => {
      const result = await api.organisations.list.v1();
      if (result instanceof Error) throw result;
      return result.organisations;
    }
  });

/** One organisation the signed-in account belongs to. */
export const organisationQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['organisations', organisationId, 'detail'] as const,
    queryFn: async () => {
      const result = await api.organisations.get.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result;
    }
  });

/** Start an organisation (global administrators only), administered by the signed-in account, which goes by `displayName` there. */
export function useCreateOrganisation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (organisation: OrganisationCreateParams) => {
      const result = await api.organisations.create.v1(organisation);
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['organisations', 'list'] })
  });
}

/** Rename the organisation. Administrators only. The response is the organisation, so the cache takes it directly. */
export function useRenameOrganisation(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => {
      const result = await api.organisations.update.v1({ id: organisationId, name });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: organisation => {
      client.setQueryData(organisationQueryOptions(organisationId).queryKey, organisation);
      return client.invalidateQueries({ queryKey: ['organisations', 'list'] });
    }
  });
}

/** Delete the organisation and everything in it. Global administrators only: anyone else is refused. */
export function useDeleteOrganisation(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const result = await api.organisations.delete.v1({ id: organisationId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['organisations', 'list'] })
  });
}

/**
 * What the organisation's subjects' states add up to, as the API works it out from its topology
 * (`organisations.status.get`): whether it is working, and the root causes if not, each with why and what it affects.
 * Asked for again whenever the organisation's controller says something changed (`useControllerFollow`).
 */
export const organisationStatusQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['organisations', organisationId, 'status'] as const,
    queryFn: async () => {
      const result = await api.organisations.status.get.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result;
    },
    refetchInterval: FOLLOWED_REFETCH_MS
  });

/**
 * Where the organisation's people are in getting started (`organisations.setup.get`): the step they are at, or none
 * once it is set up or was skipped, as for organisations made before getting started was offered.
 */
export const organisationSetupQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['organisations', organisationId, 'setup'] as const,
    queryFn: async () => {
      const result = await api.organisations.setup.get.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result;
    }
  });

/** Move getting started to a step, back or on, or finish it with none. Administrators only. */
export function useUpdateSetup(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (step: SetupStep | null) => {
      const result = await api.organisations.setup.update.v1({ id: organisationId, step });
      if (result instanceof Error) throw result;
      return result;
    },
    // The response is where it is now, so the cache takes it directly: the next step shows at once.
    onSuccess: setup => client.setQueryData(organisationSetupQueryOptions(organisationId).queryKey, setup)
  });
}

/** A step of getting started, as the API names it. */
export type SetupStep = NonNullable<SetupGetOutput['step']>;
