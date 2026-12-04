import { queryOptions } from '@tanstack/react-query';

import { adminApi } from '@/lib/api';

/** Who Cloudflare Access admitted this browser as: an administrator's email, a service token, or local development. */
export const identityQueryOptions = () =>
  queryOptions({
    queryKey: ['identity'] as const,
    queryFn: async () => {
      const api = adminApi();
      const result = await api.admin.identity.get.v1();
      if (result instanceof Error) throw result;
      return result;
    },
    staleTime: Infinity
  });
