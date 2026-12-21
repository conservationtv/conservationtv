import { Suspense, type FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { ArrowRightIcon, RocketLaunchIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';

import type { Route } from './+types/organisation-home';
import { PageActions, PageHeader, PageHeading, Section } from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { OverviewGoLive, OverviewNew } from '@/components/overview/overview-actions';
import {
  OverviewHorizon,
  OverviewPage,
  OverviewPageBody,
  OverviewPageHeader,
  OverviewPageTitle
} from '@/components/overview/overview-page';
import { GET_STARTED_STEPS, indexOfStep } from '@/components/get-started/get-started';
import { OverviewChannels } from '@/components/overview/overview-channels';
import { OverviewSignal } from '@/components/overview/overview-signal';
import { useOrganisation, useOrganisationId } from '@/hooks/use-organisation';
import { agentListQueryOptions } from '@/queries/agents';
import { cameraListQueryOptions } from '@/queries/cameras';
import { networkListQueryOptions } from '@/queries/networks';
import { streamListQueryOptions } from '@/queries/streams';
import {
  organisationQueryOptions,
  organisationSetupQueryOptions,
  organisationStatusQueryOptions
} from '@/queries/organisations';
import { topologyQueryOptions } from '@/queries/topology';
import type { RouteHandle } from '@/lib/page-prefetch';

export const meta: Route.MetaFunction = () => [{ title: 'Overview · conservation.tv studio' }];

/** What the page reads as it opens, started from a link to it before it is pressed (page-prefetch.ts). */
export const handle = {
  prefetch: ({ queryClient, params }) => {
    const { organisationId } = params;
    void queryClient.prefetchQuery(organisationQueryOptions(organisationId));
    void queryClient.prefetchQuery(streamListQueryOptions(organisationId));
    void queryClient.prefetchQuery(cameraListQueryOptions(organisationId));
    void queryClient.prefetchQuery(networkListQueryOptions(organisationId));
    void queryClient.prefetchQuery(agentListQueryOptions(organisationId));
    void queryClient.prefetchQuery(topologyQueryOptions(organisationId));
    void queryClient.prefetchQuery(organisationStatusQueryOptions(organisationId));
    void queryClient.prefetchQuery(organisationSetupQueryOptions(organisationId));
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

/**
 * Where an organisation opens: its signal, from the cameras to the channels, as the way to everything else; its
 * channels' weeks under that; and, for an organisation still getting started, the way back to it. Its header
 * sits above a horizon (overview-page.tsx).
 */
const OrganisationHomeRoute: FC = () => {
  return (
    <OverviewPage>
      <OverviewPageHeader>
        <PageHeader className="items-center">
          <PageHeading>
            {/* The title's line is kept while the name loads, so the horizon under it doesn't move. */}
            <Suspense fallback={<OverviewPageTitle aria-hidden="true">&nbsp;</OverviewPageTitle>}>
              <OrganisationTitle />
            </Suspense>
          </PageHeading>
          <PageActions>
            <OverviewGoLive />
            <OverviewNew />
          </PageActions>
        </PageHeader>
      </OverviewPageHeader>
      <OverviewHorizon />
      <OverviewPageBody>
        <Suspense fallback={null}>
          <OverviewSetup />
        </Suspense>
        <Suspense fallback={<PageLoading />}>
          <OverviewSignal />
        </Suspense>
        <Suspense fallback={null}>
          <OverviewChannels />
        </Suspense>
      </OverviewPageBody>
    </OverviewPage>
  );
};

export default OrganisationHomeRoute;

/** The organisation's name, as the page's title. */
const OrganisationTitle: FC = () => {
  const organisation = useOrganisation();
  return <OverviewPageTitle>{organisation.name}</OverviewPageTitle>;
};

/**
 * For an organisation still getting started, the way back to it: the step it is at, linking there. Nothing once it is
 * set up, or getting started was skipped.
 */
const OverviewSetup: FC = () => {
  const organisationId = useOrganisationId();
  const { data: setup } = useSuspenseQuery(organisationSetupQueryOptions(organisationId));
  if (setup.step === null) return null;
  const at = indexOfStep(setup.step);
  const title = GET_STARTED_STEPS[at]?.title;
  return (
    <Section>
      <Item variant="outline" render={<Link to="get-started" />}>
        <ItemMedia variant="icon">
          <RocketLaunchIcon />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>Continue getting started</ItemTitle>
          <ItemDescription>
            Step {at + 1} of {GET_STARTED_STEPS.length}: {title}
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <ArrowRightIcon />
        </ItemActions>
      </Item>
    </Section>
  );
};
