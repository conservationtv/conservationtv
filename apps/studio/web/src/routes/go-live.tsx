import { Suspense, type FC } from 'react';

import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@conservationtv/ui/components/empty';

import type { Route } from './+types/go-live';
import { PageLoading } from '@/components/common/page-loading';
import { BackLink, Page, PageDescription, PageHeader, PageHeading, PageTitle } from '@/components/common/page';
import { GoLive } from '@/components/go-live/go-live';
import { usePermissionCheck } from '@/hooks/use-permission-check';

export const meta: Route.MetaFunction = () => [{ title: 'Go live · conservation.tv studio' }];

/**
 * Going live from this browser, a phone's or a computer's: a camera or a screen, sent to the organisation's shows as
 * your stream for this kind of device. Those with the right to publish (`streamPublisher`, which administrators hold);
 * anyone else is told who can let them, and the API refuses them regardless.
 */
const GoLiveRoute: FC = () => {
  return (
    <Page className="gap-6">
      <BackLink to="..">Overview</BackLink>
      <PageHeader>
        <PageHeading>
          <PageTitle>Go live</PageTitle>
          <PageDescription>
            Send your camera or screen to the studio. A show’s controls offer it to take over once it is live.
          </PageDescription>
        </PageHeading>
      </PageHeader>
      <Suspense fallback={<PageLoading />}>
        <GoLiveGate />
      </Suspense>
    </Page>
  );
};

/** Going live, for those who may; why not, for anyone else. */
const GoLiveGate: FC = () => {
  const canPublish = usePermissionCheck('streamKeys.create');
  return (
    <>
      {canPublish ? (
        <GoLive />
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>You can’t go live here yet</EmptyTitle>
            <EmptyDescription>An administrator can let you on the organisation’s Members settings.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </>
  );
};

export default GoLiveRoute;
