import { Suspense, type FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { CheckCircleIcon, CircleIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';
import { Item, ItemContent, ItemGroup, ItemMedia, ItemTitle } from '@conservationtv/ui/components/item';
import { Skeleton } from '@conservationtv/ui/components/skeleton';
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
import { networkListQueryOptions } from '@/queries/networks';
import { streamListQueryOptions } from '@/queries/streams';

export const meta: Route.MetaFunction = () => [{ title: 'Overview · conservation.tv studio' }];

/**
 * Where an organisation opens: its signal, from the cameras to the channels, as the way to everything else; its
 * channels' weeks under that; and, for an organisation still being set up, the steps to its first stream. Its header
 * sits above a horizon (overview-page.tsx).
 */
const OrganisationHomeRoute: FC = () => {
  return (
    <OverviewPage>
      <OverviewPageHeader>
        <PageHeader className="items-center">
          <PageHeading>
            <Suspense fallback={<Skeleton className="h-8 w-56" />}>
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
        <Suspense fallback={<Skeleton className="h-96 w-full" />}>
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

/** The organisation's name, as the page's title. */
const OrganisationTitle: FC = () => {
  const organisation = useOrganisation();
  return <OverviewPageTitle>{organisation.name}</OverviewPageTitle>;
};

/**
 * The steps to a first stream, for an organisation still being set up, read from its lists once and together; nothing
 * once they're all done.
 */
const OverviewSetup: FC = () => {
  const organisationId = useOrganisationId();
  const [networksQuery, agentsQuery, camerasQuery, streamsQuery] = useSuspenseQueries({
    queries: [
      networkListQueryOptions(organisationId),
      agentListQueryOptions(organisationId),
      cameraListQueryOptions(organisationId),
      streamListQueryOptions(organisationId)
    ]
  });
  const steps = setupOf({
    networks: networksQuery.data,
    agents: agentsQuery.data,
    cameras: camerasQuery.data,
    streams: streamsQuery.data
  });
  if (steps.every(step => step.done)) return null;
  return <Setup steps={steps} />;
};

interface SetupProps {
  steps: SetupStep[];
}

/** The way to a first stream, each step ticked once it is done, the rest linking to where they are done. */
const Setup: FC<SetupProps> = ({ steps }) => {
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Getting set up</SectionTitle>
          <SectionDescription>From nothing to a camera on air, in order.</SectionDescription>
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
