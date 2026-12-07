import { BetterFetchError } from '@better-fetch/fetch';
import { HttpError } from '@conservationtv/studio-sdk';
import { MutationCache, QueryClient } from '@tanstack/react-query';

/** A 4xx from Better Auth or the studio API; transport failures and 5xx responses are worth retrying. */
function isClientError(error: Error): boolean {
  return (error instanceof BetterFetchError || error instanceof HttpError) && error.status < 500;
}

const mutationCache = new MutationCache({
  onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['plan'] })
});

export const queryClient: QueryClient = new QueryClient({
  mutationCache,
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: (failureCount, error) => !isClientError(error) && failureCount < 2
    }
  }
});
