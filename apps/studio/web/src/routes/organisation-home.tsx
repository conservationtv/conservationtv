import { Suspense, type FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { CheckCircleIcon, CircleIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';
import { Item, ItemContent, ItemGroup, ItemMedia, ItemTitle } from '@conservationtv/ui/components/item';
import { cn } from '@conservationtv/ui/lib/utils';

import type { Route } from './+types/organisation-home';
import {
  PageActions,
  PageHeader,
  PageHeading,
  Section,
  SectionDescription,
  SectionHeader,
  SectionHeading,
  SectionTitle
} from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { OverviewGoLive, OverviewNew } from '@/components/overview/overview-actions';
import {
  OverviewHorizon,
  OverviewPage,
  OverviewPageBody,
  OverviewPageHeader,
  OverviewPageTitle
} from '@/components/overview/overview-page';
import { setupOf, type SetupStep } from '@/components/overview/overview';
import { OverviewChannels } from '@/components/overview/overview-channels';
import { OverviewSignal } from '@/components/overview/overview-signal';
import { useOrganisation, useOrganisationId } from '@/hooks/use-organisation';
import { agentListQueryOptions } from '@/queries/agents';
import { cameraListQueryOptions } from '@/queries/cameras';
import { channelListQueryOptions } from '@/queries/channels';
import { networkListQueryOptions } from '@/queries/networks';
import { streamListQueryOptions } from '@/queries/streams';
import { organisationQueryOptions, organisationStatusQueryOptions } from '@/queries/organisations';
import { topologyQueryOptions } from '@/queries/topology';
import type { RouteHandle } from '@/lib/page-prefetch';

export const meta: Route.MetaFunction = () => [{ title: 'Overview · conservation.tv studio' }];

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
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

const OrganisationHomeRoute: FC = () => {
  return (
    <OverviewPage>
      <OverviewPageHeader>
        <PageHeader className="items-center">
          <PageHeading>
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
        <Suspense fallback={<PageLoading />}>
          <OverviewSignal />
        </Suspense>
        <Suspense fallback={null}>
          <OverviewChannels />
        </Suspense>
        <Suspense fallback={null}>
          <OverviewSetup />
        </Suspense>
      </OverviewPageBody>
    </OverviewPage>
  );
};

export default OrganisationHomeRoute;

const OrganisationTitle: FC = () => {
  const organisation = useOrganisation();
  return <OverviewPageTitle>{organisation.name}</OverviewPageTitle>;
};

const OverviewSetup: FC = () => {
  const organisationId = useOrganisationId();
  const [agentsQuery, camerasQuery, channelsQuery] = useSuspenseQueries({
    queries: [
      agentListQueryOptions(organisationId),
      cameraListQueryOptions(organisationId),
      channelListQueryOptions(organisationId)
    ]
  });
  const steps = setupOf({
    agents: agentsQuery.data,
    cameras: camerasQuery.data,
    channels: channelsQuery.data.channels
  });
  if (steps.every(step => step.done)) return null;
  return <Setup steps={steps} />;
};

interface SetupProps {
  steps: SetupStep[];
}

const Setup: FC<SetupProps> = ({ steps }) => {
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Getting set up</SectionTitle>
          <SectionDescription>From nothing to a camera on air, in three steps.</SectionDescription>
        </SectionHeading>
      </SectionHeader>
      <ItemGroup className="gap-2">
        {steps.map(step => (
          <Item key={step.to} variant="outline" size="sm" render={<Link to={step.to} />}>
            <ItemMedia variant="icon">
              {step.done ? <CheckCircleIcon weight="fill" className="text-emerald-600" /> : <CircleIcon />}
            </ItemMedia>
            <ItemContent>
              <ItemTitle className={cn(step.done && 'text-custom-text-secondary line-through')}>{step.label}</ItemTitle>
            </ItemContent>
          </Item>
        ))}
      </ItemGroup>
    </Section>
  );
};
