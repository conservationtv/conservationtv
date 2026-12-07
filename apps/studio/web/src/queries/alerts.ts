import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  DestinationCreateParams,
  DestinationListOutput,
  DestinationUpdateParams,
  IncidentListOutput
} from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';

// An organisation's alerts (apps/studio/api/src/routes/alerts.ts): the destinations they are sent to (a webhook, a
// Discord channel, or email addresses, each for every network or only some), and the incidents they are about, each
// something failing of itself for a minute, until it has been well for two. Members read both; administrators manage
// the destinations, and alone read where each reaches.

/** A destination as listed: without where it reaches. */
export type AlertDestination = DestinationListOutput['destinations'][number];

/** An incident: open, or resolved in the last week. */
export type AlertIncident = IncidentListOutput['incidents'][number];

/** How often the incidents are read again while they are shown: as often as the organisation's status is. */
const INCIDENTS_REFETCH_MS = 30_000;

/** The organisation's alert destinations, oldest first. */
export const alertDestinationListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['alerts', organisationId, 'destinations'] as const,
    queryFn: async () => {
      const result = await api.organisations.alerts.destinations.list.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.destinations;
    }
  });

/** One destination with where it reaches (a webhook's with its signing secret): administrators only. */
export const alertDestinationQueryOptions = (organisationId: string, destinationId: string) =>
  queryOptions({
    queryKey: ['alerts', organisationId, 'destinations', destinationId] as const,
    queryFn: async () => {
      const result = await api.organisations.alerts.destinations.get.v1({ id: organisationId, destinationId });
      if (result instanceof Error) throw result;
      return result;
    }
  });

/** The organisation's incidents, newest first: those open, and those resolved in the last week. */
export const alertIncidentListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['alerts', organisationId, 'incidents'] as const,
    queryFn: async () => {
      const result = await api.organisations.alerts.incidents.list.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.incidents;
    },
    refetchInterval: INCIDENTS_REFETCH_MS
  });

/** Add a destination. A webhook's signing secret is made by the API. */
export function useCreateAlertDestination(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (destination: Omit<DestinationCreateParams, 'id'>) => {
      const result = await api.organisations.alerts.destinations.create.v1({ id: organisationId, ...destination });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['alerts', organisationId, 'destinations'] })
  });
}

/** Change a destination: its name, where it reaches (of the kind it is), its networks, or whether it is on. */
export function useUpdateAlertDestination(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (changes: Omit<DestinationUpdateParams, 'id'>) => {
      const result = await api.organisations.alerts.destinations.update.v1({ id: organisationId, ...changes });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['alerts', organisationId, 'destinations'] })
  });
}

/** Remove a destination: it is sent nothing more. */
export function useDeleteAlertDestination(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (destinationId: string) => {
      const result = await api.organisations.alerts.destinations.delete.v1({ id: organisationId, destinationId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['alerts', organisationId, 'destinations'] })
  });
}

/** Send a destination a test alert now. Answers whether it was delivered, and if not, why. */
export function useTestAlertDestination(organisationId: string) {
  return useMutation({
    mutationFn: async (destinationId: string) => {
      const result = await api.organisations.alerts.destinations.test.v1({ id: organisationId, destinationId });
      if (result instanceof Error) throw result;
      return result;
    }
  });
}
