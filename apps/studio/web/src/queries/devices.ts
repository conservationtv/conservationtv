import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type { DeviceUpdateParams } from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';

export const deviceListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['devices', organisationId, 'list'] as const,
    queryFn: async () => {
      const result = await api.organisations.devices.list.v2({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.devices;
    }
  });

export const deviceAddressListQueryOptions = (organisationId: string, deviceId: string) =>
  queryOptions({
    queryKey: ['devices', organisationId, 'addresses', deviceId] as const,
    queryFn: async () => {
      const result = await api.organisations.devices.listAddresses.v1({ id: organisationId, deviceId });
      if (result instanceof Error) throw result;
      return result.addresses;
    }
  });

/**
 * Rename a device, or move it to another network. Whatever is drawn from devices (agents, cameras, stream topologies)
 * carries their names, so those are read again too.
 */
export function useUpdateDevice(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (changes: Omit<DeviceUpdateParams, 'id'>) => {
      const result = await api.organisations.devices.update.v1({ id: organisationId, ...changes });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['devices', organisationId] }),
        client.invalidateQueries({ queryKey: ['agents', organisationId] }),
        client.invalidateQueries({ queryKey: ['cameras', organisationId] })
      ])
  });
}

/**
 * Read a device's key pair, private key included, to set an agent up with. Administrators only, and asked for on
 * demand: a mutation rather than a query, so the private key is never kept in the cache.
 */
export function useRevealKeyPair(organisationId: string) {
  return useMutation({
    mutationFn: async (deviceId: string) => {
      const result = await api.organisations.devices.getKeyPair.v1({ id: organisationId, deviceId });
      if (result instanceof Error) throw result;
      return result;
    }
  });
}
