import { Suspense, type FC } from 'react';
import { useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query';
import { CaretRightIcon, HardDrivesIcon, PlusIcon } from '@phosphor-icons/react';
import { Link, Outlet } from 'react-router';
import type { Agent, Network } from '@conservationtv/studio-sdk';
import { Badge } from '@conservationtv/ui/components/badge';
import { Button } from '@conservationtv/ui/components/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle
} from '@conservationtv/ui/components/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';

import type { Route } from './+types/agents';
import {
  PageActions,
  PageDescription,
  PageHeader,
  PageHeading,
  PageTitle,
  Section,
  SectionHeader,
  SectionTitle
} from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { SubjectHealth } from '@/components/devices/subject-health';
import { deviceSubjectId } from '@/components/devices/subjects';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { agentListQueryOptions } from '@/queries/agents';
import { networkListQueryOptions } from '@/queries/networks';
import { organisationStatusQueryOptions } from '@/queries/organisations';
import type { RouteHandle } from '@/lib/page-prefetch';

export const meta: Route.MetaFunction = () => [{ title: 'Connectors · conservation.tv studio' }];

/** What the page reads as it opens, started from a link to it before it is pressed (page-prefetch.ts). */
export const handle = {
  prefetch: ({ queryClient, params }) => {
    const { organisationId } = params;
    void queryClient.prefetchQuery(agentListQueryOptions(organisationId));
    void queryClient.prefetchQuery(networkListQueryOptions(organisationId));
    void queryClient.prefetchQuery(organisationStatusQueryOptions(organisationId));
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

/**
 * An organisation's agents, by the network each is on: the programs that pull from the cameras there and deliver
 * their streams. Each opens its own page, which asks the agent itself how it is doing. Administrators add them here.
 */
const AgentsRoute: FC = () => {
  return (
    <>
      <PageHeader>
        <PageHeading>
          <PageTitle>Connectors</PageTitle>
          <PageDescription>
            A connector runs on a machine at one of your sites. The active connector on a network pulls from its cameras
            and delivers their streams; the others stand by.
          </PageDescription>
        </PageHeading>
        <Suspense fallback={null}>
          <AddAgentAction />
        </Suspense>
      </PageHeader>
      <Suspense fallback={<PageLoading />}>
        <AgentList />
      </Suspense>
      {/* A dialog routed over the page, such as adding one: `new`. */}
      <Outlet />
    </>
  );
};

/** Adding an agent: for those who may, once there is a network to add it to. */
const AddAgentAction: FC = () => {
  const organisationId = useOrganisationId();
  const canCreateAgents = usePermissionCheck('agents.create', 'devices.create');
  const networksQuery = useSuspenseQuery(networkListQueryOptions(organisationId));
  if (!canCreateAgents || networksQuery.data.length === 0) return null;
  return (
    <PageActions>
      <Button nativeButton={false} render={<Link to="new" />}>
        <PlusIcon />
        Add connector
      </Button>
    </PageActions>
  );
};

/** The agents by network; or that there are none yet, and what to add first. */
const AgentList: FC = () => {
  const organisationId = useOrganisationId();
  const [agentsQuery, networksQuery] = useSuspenseQueries({
    queries: [
      agentListQueryOptions(organisationId),
      networkListQueryOptions(organisationId),
      // What each agent's health reads (SubjectHealth), loaded with the page.
      organisationStatusQueryOptions(organisationId)
    ]
  });
  const networks = networksQuery.data;
  const agents = agentsQuery.data;
  return (
    <>
      {agents.length === 0 && (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <HardDrivesIcon />
            </EmptyMedia>
            <EmptyTitle>No connectors yet</EmptyTitle>
            <EmptyDescription>
              {networks.length > 0
                ? 'Add a connector to a network, then start it on a machine there with the key it is given.'
                : 'A connector belongs to a network. Add the network it will run on first.'}
            </EmptyDescription>
          </EmptyHeader>
          {networks.length === 0 && (
            <EmptyContent>
              <Button variant="outline" nativeButton={false} render={<Link to="../networks" relative="path" />}>
                Go to networks
              </Button>
            </EmptyContent>
          )}
        </Empty>
      )}
      {networks.map(network => (
        <NetworkAgents
          key={network.id}
          network={network}
          agents={agents.filter(agent => agent.networkId === network.id)}
        />
      ))}
    </>
  );
};

export default AgentsRoute;

interface NetworkAgentsProps {
  network: Network;
  /** The agents on this network. */
  agents: Agent[];
}

/** One network's agents, the active one first; nothing at all for a network without any. */
const NetworkAgents: FC<NetworkAgentsProps> = ({ network, agents }) => {
  if (agents.length === 0) return null;
  const ordered = agents.toSorted((a, b) => Number(b.active) - Number(a.active) || b.priority - a.priority);
  return (
    <Section>
      <SectionHeader>
        <SectionTitle>{network.name}</SectionTitle>
      </SectionHeader>
      <ItemGroup className="gap-2">
        {ordered.map(agent => (
          <Item key={agent.id} variant="outline" render={<Link to={agent.id} />}>
            <ItemMedia variant="icon">
              <HardDrivesIcon />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>
                {agent.device?.name ?? 'Unnamed connector'}
                {agent.active ? <Badge variant="secondary">Active</Badge> : <Badge variant="outline">Standby</Badge>}
              </ItemTitle>
              <ItemDescription>Priority {agent.priority}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <SubjectHealth subjectId={deviceSubjectId(agent.id)} />
              <CaretRightIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
            </ItemActions>
          </Item>
        ))}
      </ItemGroup>
    </Section>
  );
};
