import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { followController } from '@/lib/controller-follow';

/** How long after the controller says something changed before asking again: a change often comes as several. */
const SETTLE_MS = 300;

/**
 * Follow the organisation's controller while mounted: whenever it says something changed, what is read of the
 * organisation's topology, plan, outputs, status and decisions is asked for again, by whichever of them a page is showing. So a
 * takeover, an agent going or a camera recovering shows as it happens, and none of those reads needs asking for on a
 * short timer (`FOLLOWED_REFETCH_MS`, src/queries/followed.ts).
 */
export function useControllerFollow(organisationId: string) {
  const queryClient = useQueryClient();
  useEffect(() => {
    const stopped = new AbortController();
    let settling: ReturnType<typeof setTimeout> | undefined = undefined;
    const ask = () => {
      settling = undefined;
      void queryClient.invalidateQueries({ queryKey: ['controller', organisationId] });
      void queryClient.invalidateQueries({ queryKey: ['topology', organisationId] });
      void queryClient.invalidateQueries({ queryKey: ['plan', organisationId] });
      // Which agent runs each output and which stands by: a takeover swaps them.
      void queryClient.invalidateQueries({ queryKey: ['outputs', organisationId, 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['organisations', organisationId, 'status'] });
    };
    const changed = () => {
      if (settling === undefined) settling = setTimeout(ask, SETTLE_MS);
    };
    void followController(organisationId, changed, stopped.signal);
    return () => {
      clearTimeout(settling);
      stopped.abort();
    };
  }, [organisationId, queryClient]);
}
