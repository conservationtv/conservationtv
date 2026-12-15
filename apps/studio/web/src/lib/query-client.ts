import { BetterFetchError } from '@better-fetch/fetch';
import { HttpError } from '@conservationtv/studio-sdk';
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';

import { isAccessQuery } from '@/queries/access';

/** A 4xx from Better Auth or the studio API; transport failures and 5xx responses are worth retrying. */
function isClientError(error: Error): boolean {
  return (error instanceof BetterFetchError || error instanceof HttpError) && error.status < 500;
}

/**
 * A refusal means what the pages offered was out of date: what the signed-in account may do (queries/access.ts) is read
 * again, so they stop offering it. Every organisation's, since a refusal names none.
 */
function refreshAccessAfterRefusal(error: Error) {
  if (!(error instanceof HttpError) || error.status !== 403) return;
  void queryClient.invalidateQueries({ predicate: query => isAccessQuery(query.queryKey) });
}

/**
 * The plan (queries/plan.ts) is derived from the whole topology, so anything changed may change it: it is asked for
 * again after every change, whichever one it was, and no mutation has to know it exists.
 */
const mutationCache = new MutationCache({
  onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['plan'] }),
  onError: refreshAccessAfterRefusal
});

const queryCache = new QueryCache({ onError: refreshAccessAfterRefusal });

export const queryClient: QueryClient = new QueryClient({
  mutationCache,
  queryCache,
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: (failureCount, error) => !isClientError(error) && failureCount < 2
    }
  }
});
