import type { FC } from 'react';
import { useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query';
import { Link, Outlet } from 'react-router';
import { BellSimpleIcon, CheckCircleIcon, PlusIcon } from '@phosphor-icons/react';
import { Badge } from '@conservationtv/ui/components/badge';
import { Button } from '@conservationtv/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';

import type { Route } from './+types/settings-alerts';
import {
  AlertDestinationSwitch,
  DeleteAlertDestinationDialog,
  EditAlertDestinationDialog,
  TestAlertDestinationDialog
} from '@/components/alerts/alert-destination-dialogs';
import { ALERT_DESTINATION_KIND_DETAILS, alertNetworksWordsOf, incidentTitleOf } from '@/components/alerts/alerts';
import { Section, SectionDescription, SectionHeader, SectionHeading, SectionTitle } from '@/components/common/page';
import { StatusLabel } from '@/components/common/status';
import { useIsAdministrator, useOrganisationId } from '@/hooks/use-organisation';
import { formatRelative } from '@/lib/format';
import type { RouteHandle } from '@/lib/page-prefetch';
import {
  alertDestinationListQueryOptions,
  alertIncidentListQueryOptions,
  type AlertDestination,
  type AlertIncident
} from '@/queries/alerts';
import { networkListQueryOptions } from '@/queries/networks';

export const meta: Route.MetaFunction = () => [{ title: 'Alerts · conservation.tv studio' }];

/** What the page reads as it opens, started from a link to it before it is pressed (page-prefetch.ts). */
export const handle = {
  prefetch: ({ queryClient, params }) => {
    const { organisationId } = params;
    void queryClient.prefetchQuery(alertIncidentListQueryOptions(organisationId));
    void queryClient.prefetchQuery(alertDestinationListQueryOptions(organisationId));
    void queryClient.prefetchQuery(networkListQueryOptions(organisationId));
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

/**
 * Who hears when something fails, and what has. First the incidents, open and from the last week: each something the
 * organisation asks for that failed of itself for a minute, until it was well for two. Then the destinations alerts
 * about them are sent to, each a webhook, a Discord channel or email addresses, for every network or only some.
 * Everyone reads them; administrators add, change, test, switch off and remove destinations.
 */
const SettingsAlertsRoute: FC = () => {
  const organisationId = useOrganisationId();
  const administrator = useIsAdministrator();
  const [incidentsQuery, destinationsQuery] = useSuspenseQueries({
    queries: [alertIncidentListQueryOptions(organisationId), alertDestinationListQueryOptions(organisationId)]
  });
  const incidents = incidentsQuery.data;
  const destinations = destinationsQuery.data;
  return (
    <>
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Incidents</SectionTitle>
            <SectionDescription>
              Something failing of itself for a minute opens one, and it resolves once it has been well for two. What
              fails only because something it needs has is listed under the incident for that.
            </SectionDescription>
          </SectionHeading>
        </SectionHeader>
        {incidents.length > 0 ? (
          <ItemGroup className="gap-2">
            {incidents.map(incident => (
              <IncidentRow key={incident.id} incident={incident} />
            ))}
          </ItemGroup>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CheckCircleIcon />
              </EmptyMedia>
              <EmptyTitle>No incidents this week</EmptyTitle>
              <EmptyDescription>Everything that was asked for has kept working.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </Section>
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Destinations</SectionTitle>
            <SectionDescription>
              Where alerts go when an incident opens and when it resolves: a webhook, a Discord channel, or email.
            </SectionDescription>
          </SectionHeading>
          {administrator && (
            <Button variant="outline" size="sm" nativeButton={false} render={<Link to="new" />}>
              <PlusIcon />
              Add destination
            </Button>
          )}
        </SectionHeader>
        {destinations.length > 0 ? (
          <ItemGroup className="gap-2">
            {destinations.map(destination => (
              <DestinationRow key={destination.id} destination={destination} />
            ))}
          </ItemGroup>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BellSimpleIcon />
              </EmptyMedia>
              <EmptyTitle>No destinations yet</EmptyTitle>
              <EmptyDescription>
                {administrator
                  ? 'Add one to hear when something fails.'
                  : 'An administrator adds them. Until then, incidents are only listed here.'}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </Section>
      {/* A dialog routed over the page: adding a destination at `new`. */}
      <Outlet />
    </>
  );
};

export default SettingsAlertsRoute;

interface IncidentRowProps {
  incident: AlertIncident;
}

/** An incident: what failed, why, what that affects, and when it opened and resolved. */
const IncidentRow: FC<IncidentRowProps> = ({ incident }) => {
  const resolved = incident.state === 'resolved';
  return (
    <Item variant="outline">
      <ItemContent className="min-w-0">
        <ItemTitle className="flex-wrap">
          {incidentTitleOf(incident)}
          <StatusLabel status={resolved ? 'ok' : 'failing'}>{resolved ? 'Resolved' : 'Open'}</StatusLabel>
        </ItemTitle>
        {incident.reasons.length > 0 && <ItemDescription>{incident.reasons.join(' · ')}</ItemDescription>}
        {incident.affects.length > 0 && (
          <ItemDescription>Affects {incident.affects.map(affected => affected.name).join(', ')}</ItemDescription>
        )}
        <ItemDescription>
          {incident.openedAt && `Opened ${formatRelative(incident.openedAt)}`}
          {incident.resolvedAt && ` · Resolved ${formatRelative(incident.resolvedAt)}`}
        </ItemDescription>
      </ItemContent>
    </Item>
  );
};

interface DestinationRowProps {
  destination: AlertDestination;
}

/**
 * A destination: its name and kind, the networks it is for, and when an alert last reached it, or why the last
 * failed; and, for administrators, switching it on or off, testing, changing and removing it.
 */
const DestinationRow: FC<DestinationRowProps> = ({ destination }) => {
  const organisationId = useOrganisationId();
  const administrator = useIsAdministrator();
  const networksQuery = useSuspenseQuery(networkListQueryOptions(organisationId));
  const networks = networksQuery.data;
  const kind = ALERT_DESTINATION_KIND_DETAILS[destination.kind];
  const KindIcon = kind.icon;
  return (
    <Item variant="outline">
      <ItemMedia variant="icon">
        <KindIcon />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="flex-wrap">
          {destination.name}
          <Badge variant="outline">{kind.label}</Badge>
          {!destination.enabled && <Badge variant="outline">Off</Badge>}
        </ItemTitle>
        <ItemDescription>
          {alertNetworksWordsOf(destination.networkIds, networks)} ·{' '}
          {destination.lastDeliveredAt
            ? `Last alert delivered ${formatRelative(destination.lastDeliveredAt)}`
            : 'No alert delivered yet'}
        </ItemDescription>
        {destination.lastError && (
          <ItemDescription className="text-destructive">Failing: {destination.lastError}</ItemDescription>
        )}
      </ItemContent>
      {administrator && (
        <ItemActions>
          <AlertDestinationSwitch destination={destination} />
          <TestAlertDestinationDialog destination={destination} />
          <EditAlertDestinationDialog destination={destination} />
          <DeleteAlertDestinationDialog destination={destination} />
        </ItemActions>
      )}
    </Item>
  );
};
