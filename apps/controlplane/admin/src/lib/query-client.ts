import { HttpError } from '@conservationtv/controlplane-sdk';
import { QueryClient } from '@tanstack/react-query';

/** A 4xx from the admin API: retrying asks the same again. Transport failures and 5xx responses are worth retrying. */
function isClientError(error: Error): boolean {
  return error instanceof HttpError && error.status < 500;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (failureCount, error) => !isClientError(error) && failureCount < 2
    }
  }
});
