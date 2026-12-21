import { Suspense, type FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { Button } from '@conservationtv/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@conservationtv/ui/components/empty';

import type { Route } from './+types/get-started';
import { FormError } from '@/components/common/form-error';
import {
  BackLink,
  Page,
  PageActions,
  PageDescription,
  PageHeader,
  PageHeading,
  PageTitle
} from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { Step, Steps } from '@/components/common/steps';
import { CamerasStep } from '@/components/get-started/cameras-step';
import { ChannelsStep } from '@/components/get-started/channels-step';
import { ConnectorStep } from '@/components/get-started/connector-step';
import { GET_STARTED_STEPS, indexOfStep, stepAfter } from '@/components/get-started/get-started';
import { GetStartedStepList } from '@/components/get-started/get-started-parts';
import { LayoutStep } from '@/components/get-started/layout-step';
import { PublishingStep } from '@/components/get-started/publishing-step';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import type { RouteHandle } from '@/lib/page-prefetch';
import { agentListQueryOptions } from '@/queries/agents';
import { organisationSetupQueryOptions, useUpdateSetup, type SetupStep } from '@/queries/organisations';

export const meta: Route.MetaFunction = () => [{ title: 'Get started · conservation.tv studio' }];

/** What the page reads as it opens, started from a link to it before it is pressed (page-prefetch.ts). */
export const handle = {
  prefetch: ({ queryClient, params }) => {
    const { organisationId } = params;
    void queryClient.prefetchQuery(organisationSetupQueryOptions(organisationId));
    void queryClient.prefetchQuery(agentListQueryOptions(organisationId));
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

/**
 * Getting started, where a new organisation opens: from nothing to a show going out, a step at a time, the steps beside
 * it. Each step goes on by itself where it can tell it is done (a connector answering) and by a press where it can't;
 * where the organisation is is kept on it (`organisations.setup`), so it picks up where it was left. From the cameras
 * on, the rest can be skipped, to publishing or altogether.
 */
const GetStartedRoute: FC = () => {
  return (
    <Page className="gap-6">
      <BackLink to="..">Overview</BackLink>
      <Suspense fallback={<PageLoading />}>
        <GetStarted />
      </Suspense>
    </Page>
  );
};

export default GetStartedRoute;

const GetStarted: FC = () => {
  const organisationId = useOrganisationId();
  const navigate = useNavigate();
  const canEdit = usePermissionCheck('organisations.edit');
  const { data: setup } = useSuspenseQuery(organisationSetupQueryOptions(organisationId));
  const update = useUpdateSetup(organisationId);
  const step = setup.step;
  const moveTo = (next: SetupStep) => update.mutate(next);
  const finish = (to: string) => update.mutate(null, { onSuccess: () => navigate(to, { replace: true }) });
  if (step === null) return <SetUp />;
  if (!canEdit) return <NotAdministrator />;
  const next = () => {
    const after = stepAfter(step);
    if (after) moveTo(after);
  };
  const past = indexOfStep(step);
  return (
    <>
      <PageHeader>
        <PageHeading>
          <PageTitle>Get started</PageTitle>
          <PageDescription>
            From nothing to your livecams streaming, in {GET_STARTED_STEPS.length} steps.
          </PageDescription>
        </PageHeading>
        {/* Once there is a camera to look at, the rest can wait: to publishing, or until later. */}
        {past >= indexOfStep('cameras') && (
          <PageActions>
            {step !== 'publishing' && (
              <Button variant="outline" size="sm" onClick={() => moveTo('publishing')}>
                Skip to end
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => finish('..')}>
              Skip and configure the rest later
            </Button>
          </PageActions>
        )}
      </PageHeader>
      <FormError error={update.error} />
      <div className="grid items-start gap-8 md:grid-cols-[12rem_1fr]">
        <nav aria-label="Steps" className="md:sticky md:top-4">
          <GetStartedStepList current={step} onGoBack={moveTo} />
        </nav>
        <Suspense fallback={<PageLoading />}>
          <Steps active={step}>
            <Step value="connector">
              <ConnectorStep onConnected={() => moveTo('cameras')} />
            </Step>
            <Step value="cameras">
              <CamerasStep onContinue={next} />
            </Step>
            <Step value="channels">
              <ChannelsStep onContinue={next} />
            </Step>
            <Step value="layout">
              <LayoutStep onContinue={next} />
            </Step>
            <Step value="publishing">
              <PublishingStep onFinish={showId => finish(showId ? `../shows/${showId}` : '..')} />
            </Step>
          </Steps>
        </Suspense>
      </div>
    </>
  );
};

/** For an organisation that is set up, or skipped getting started. */
const SetUp: FC = () => {
  const navigate = useNavigate();
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyTitle>You’re all set up</EmptyTitle>
        <EmptyDescription>Everything getting started covers is on the overview, and in the sidebar.</EmptyDescription>
      </EmptyHeader>
      <Button variant="outline" onClick={() => navigate('..')}>
        Go to the overview
      </Button>
    </Empty>
  );
};

/** For a member who can't change the organisation: setting it up is its administrators'. */
const NotAdministrator: FC = () => {
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyTitle>This organisation is still being set up</EmptyTitle>
        <EmptyDescription>
          Its administrators are getting it started. Once they have, its cameras and shows are on the overview.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
};
