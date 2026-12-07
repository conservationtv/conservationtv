import { useEffect, type FC } from 'react';
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';

import { useOrganisationId } from '@/hooks/use-organisation';
import { liveExposureListQueryOptions, type LiveExposure } from '@/queries/publishing';
import { streamMoqReadQueryOptions, type MoqRead } from '@/queries/streams';

interface LiveDelivery {
  id: string;
  streamId: string;
}

interface ListedExposure extends LiveExposure {
  id: string;
}

function liveDeliveries(exposures: ListedExposure[]): LiveDelivery[] {
  return exposures.filter(exposure => exposure.live === true).map(({ id, streamId }) => ({ id, streamId }));
}

function readsElsewhere(read: MoqRead, liveIds: Set<string>): boolean {
  if ('failure' in read) return true;
  return read.exposureId !== undefined && !liveIds.has(read.exposureId);
}

/**
 * Asks again for any stream's read that dials a delivery not live, or was refused, once another of its deliveries is
 * live, whenever the deliveries live change: from the live list the show's page reads anyway. Renders nothing.
 */
export const StreamReadRefresh: FC = () => {
  const organisationId = useOrganisationId();
  const client = useQueryClient();
  const liveQuery = useSuspenseQuery({ ...liveExposureListQueryOptions(organisationId), select: liveDeliveries });
  const live = liveQuery.data;
  useEffect(() => {
    const liveIds = new Set(live.map(delivery => delivery.id));
    for (const streamId of new Set(live.map(delivery => delivery.streamId))) {
      const { queryKey } = streamMoqReadQueryOptions(organisationId, streamId);
      const read = client.getQueryData(queryKey);
      if (read !== undefined && readsElsewhere(read, liveIds)) void client.invalidateQueries({ queryKey, exact: true });
    }
  }, [client, organisationId, live]);
  return null;
};
