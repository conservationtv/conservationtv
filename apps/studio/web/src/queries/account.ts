import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type { AccountUpdateParams } from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';

/** The signed-in account, as the studio API lets it see itself. */
export const accountQueryOptions = () =>
  queryOptions({
    queryKey: ['account', 'current'] as const,
    queryFn: async () => {
      // The SDK returns its failures as values; TanStack Query needs them thrown.
      const account = await api.account.get.v1();
      if (account instanceof Error) throw account;
      return account;
    }
  });

/** Change the account's profile fields; the response is the updated account, so the cache takes it directly. */
export function useUpdateAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (changes: AccountUpdateParams) => {
      const account = await api.account.update.v1(changes);
      if (account instanceof Error) throw account;
      return account;
    },
    onSuccess: account => queryClient.setQueryData(accountQueryOptions().queryKey, account)
  });
}

/** What the signed-in account may do outside any organisation: whether it may create one, as global administrators may. */
export const accountAccessQueryOptions = () =>
  queryOptions({
    queryKey: ['account', 'access'] as const,
    queryFn: async () => {
      const access = await api.account.permissions.get.v1();
      if (access instanceof Error) throw access;
      return access;
    }
  });
