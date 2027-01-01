import { Suspense, type FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { Link, Outlet } from 'react-router';
import { BroadcastIcon, CaretDownIcon, CloudIcon, PlusIcon, ShareNetworkIcon } from '@phosphor-icons/react';
import type { Device, Network, Stream } from '@conservationtv/studio-sdk';
import { Badge } from '@conservationtv/ui/components/badge';
import { Button } from '@conservationtv/ui/components/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@conservationtv/ui/components/collapsible';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';

import type { Route } from './+types/gateways';
import {
  PageActions,
  PageDescription,
  PageHeader,
  PageHeading,
  PageTitle,
  Section,
  SectionDescription,
  SectionHeader,
  SectionHeading,
  SectionTitle
} from '@/components/common/page';
import { Permitted } from '@/components/app/organisation';
import { PageLoading } from '@/components/common/page-loading';
import { networkNameOf } from '@/components/devices/devices';
import { SubjectHealth } from '@/components/devices/subject-health';
import { deviceSubjectId } from '@/components/devices/subjects';
import {
  DeleteGatewayDialog,
  EditCloudflareMoqDialog,
  EditGatewayDialog,
  EditRelayDialog
} from '@/components/gateways/gateway-dialogs';
import { GatewayEndpoints } from '@/components/gateways/gateway-endpoints';
import { GatewayHostname } from '@/components/gateways/gateway-hostname';
import {
  gatewayKindLabelOf,
  gatewayOverridesOf,
  isCloudflareMoqGateway,
  isRelayGateway,
  type ListedGateway
} from '@/components/gateways/gateways';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { counted } from '@/lib/format';
import { deviceListQueryOptions } from '@/queries/devices';
import { gatewayListQueryOptions } from '@/queries/gateways';
import { networkListQueryOptions } from '@/queries/networks';
import { organisationStatusQueryOptions } from '@/queries/organisations';
import { streamListQueryOptions } from '@/queries/streams';
import type { RouteHandle } from '@/lib/page-prefetch';

export const meta: Route.MetaFunction = () => [{ title: 'Gateways · conservation.tv studio' }];

/** What the page reads as it opens, started from a link to it before it is pressed (page-prefetch.ts). */
export const handle = {
  prefetch: ({ queryClient, params }) => {
    const { organisationId } = params;
    void queryClient.prefetchQuery(gatewayListQueryOptions(organisationId));
    void queryClient.prefetchQuery(networkListQueryOptions(organisationId));
    void queryClient.prefetchQuery(streamListQueryOptions(organisationId));
    void queryClient.prefetchQuery(deviceListQueryOptions(organisationId));
    void queryClient.prefetchQuery(organisationStatusQueryOptions(organisationId));
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

/**
 * Where an organisation's streams are delivered: conservation.tv itself, built in and the same for everyone, then the
 * organisation's own MediaMTX servers, each run by the active agent on its network, its IRLrelays relays, and its
 * Cloudflare MoQ relays. Everyone reads them; administrators add, change and remove the organisation's own.
 */
const GatewaysRoute: FC = () => {
  return (
    <>
      <PageHeader>
        <PageHeading>
          <PageTitle>Gateways</PageTitle>
          <PageDescription>
            Where your streams are delivered. conservation.tv carries them to viewers anywhere; a MediaMTX gateway on
            one of your networks serves them there, run by that network’s active connector; an IRLrelays relay carries
            one phone or bonded encoder’s stream to your outputs; a Cloudflare MoQ relay carries them from your own
            Cloudflare account.
          </PageDescription>
        </PageHeading>
        <Suspense fallback={null}>
          <Permitted to={['gateways.create']}>
            <PageActions>
              <Button variant="outline" nativeButton={false} render={<Link to="new/cloudflare-moq" />}>
                <PlusIcon />
                Add Cloudflare MoQ relay
              </Button>
              <Button variant="outline" nativeButton={false} render={<Link to="new/irlrelays" />}>
                <PlusIcon />
                Add IRLrelays relay
              </Button>
              <Button nativeButton={false} render={<Link to="new" />}>
                <PlusIcon />
                Add gateway
              </Button>
            </PageActions>
          </Permitted>
        </Suspense>
      </PageHeader>
      <Suspense fallback={<PageLoading />}>
        <GatewayList />
      </Suspense>
      {/* A dialog routed over the page, such as adding one: `new`. */}
      <Outlet />
    </>
  );
};

/** The built-in gateways, then the organisation’s own, each with what it carries and what runs it. */
const GatewayList: FC = () => {
  const organisationId = useOrganisationId();
  const [gatewaysQuery, networksQuery, streamsQuery, devicesQuery] = useSuspenseQueries({
    queries: [
      gatewayListQueryOptions(organisationId),
      networkListQueryOptions(organisationId),
      streamListQueryOptions(organisationId),
      deviceListQueryOptions(organisationId),
      // What each runner's health reads (SubjectHealth), loaded with the page.
      organisationStatusQueryOptions(organisationId)
    ]
  });
  const builtin = gatewaysQuery.data.filter(gateway => gateway.builtin);
  const own = gatewaysQuery.data.filter(gateway => !gateway.builtin);
  const networks = networksQuery.data;
  return (
    <>
      <ItemGroup className="gap-2">
        {builtin.map(gateway => (
          <BuiltinGatewayRow
            key={gateway.id}
            gateway={gateway}
            streamCount={streamCountOf(streamsQuery.data, gateway.id)}
          />
        ))}
      </ItemGroup>
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Your gateways</SectionTitle>
            <SectionDescription>
              MediaMTX servers on your networks, IRLrelays relays, and Cloudflare MoQ relays.
            </SectionDescription>
          </SectionHeading>
        </SectionHeader>
        {own.length > 0 ? (
          <ItemGroup className="gap-2">
            {own.map(gateway => {
              if (isRelayGateway(gateway)) {
                return (
                  <RelayGatewayRow
                    key={gateway.id}
                    gateway={gateway}
                    streamCount={streamCountOf(streamsQuery.data, gateway.id)}
                  />
                );
              }
              if (isCloudflareMoqGateway(gateway)) {
                return (
                  <CloudflareMoqGatewayRow
                    key={gateway.id}
                    gateway={gateway}
                    streamCount={streamCountOf(streamsQuery.data, gateway.id)}
                  />
                );
              }
              const runner = runnerOf(gateway, networks, devicesQuery.data);
              return (
                <GatewayRow
                  key={gateway.id}
                  gateway={gateway}
                  networks={networks}
                  streamCount={streamCountOf(streamsQuery.data, gateway.id)}
                  runner={runner}
                />
              );
            })}
          </ItemGroup>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ShareNetworkIcon />
              </EmptyMedia>
              <EmptyTitle>No gateways of your own</EmptyTitle>
              <EmptyDescription>
                Add a MediaMTX gateway to serve streams on a network, for viewers and recorders there.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </Section>
    </>
  );
};

export default GatewaysRoute;

/** How many streams are delivered to the gateway: those with an exposure on it. */
function streamCountOf(streams: Stream[], gatewayId: string): number {
  return streams.filter(stream => stream.exposures.some(exposure => exposure.gatewayId === gatewayId)).length;
}

/** The agent running the gateway: the active agent on its network, if it is on one and that has one. */
function runnerOf(gateway: ListedGateway, networks: Network[], devices: Device[]): Device | undefined {
  const network = networks.find(candidate => candidate.id === gateway.networkId);
  return devices.find(device => device.id === network?.activeAgent?.id);
}

interface BuiltinGatewayRowProps {
  gateway: ListedGateway;
  streamCount: number;
}

/** A built-in gateway: what it is and how many streams it carries. Nobody changes it. */
const BuiltinGatewayRow: FC<BuiltinGatewayRowProps> = ({ gateway, streamCount }) => {
  return (
    <Item variant="outline">
      <ItemMedia variant="icon">
        <CloudIcon />
      </ItemMedia>
      <ItemContent>
        <ItemTitle>
          {gateway.name}
          <Badge variant="secondary">Built-in</Badge>
        </ItemTitle>
        <ItemDescription>
          {gatewayKindLabelOf(gateway.kind)} · Internet · {counted(streamCount, 'stream')}
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <span className="text-custom-12 text-custom-text-secondary">Read-only</span>
      </ItemActions>
    </Item>
  );
};

interface RelayGatewayRowProps {
  gateway: ListedGateway;
  streamCount: number;
}

/**
 * An IRLrelays relay: hosted, so on the internet and run by nobody of the organisation's, and holding one stream at a
 * time, which a stream's encoder settings send to it by name. It takes no previews.
 */
const RelayGatewayRow: FC<RelayGatewayRowProps> = ({ gateway, streamCount }) => {
  const canEditGateways = usePermissionCheck('gateways.edit');
  const canRemoveGateways = usePermissionCheck('gateways.remove');
  return (
    <Item variant="outline">
      <ItemMedia variant="icon">
        <BroadcastIcon />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="max-w-full">
          <span className="truncate">{gateway.name}</span>
        </ItemTitle>
        <ItemDescription>
          {gatewayKindLabelOf(gateway.kind)} · Internet · {streamCount === 0 ? 'Free' : 'Holds a stream'}
        </ItemDescription>
      </ItemContent>
      {(canEditGateways || canRemoveGateways) && (
        <ItemActions>
          {canEditGateways && <EditRelayDialog gateway={gateway} />}
          {canRemoveGateways && <DeleteGatewayDialog gateway={gateway} />}
        </ItemActions>
      )}
    </Item>
  );
};

interface CloudflareMoqGatewayRowProps {
  gateway: ListedGateway;
  streamCount: number;
}

/**
 * A Cloudflare MoQ relay: in the organisation's own Cloudflare account, so on the internet and run by nobody of the
 * organisation's, and carrying every stream delivered to it.
 */
const CloudflareMoqGatewayRow: FC<CloudflareMoqGatewayRowProps> = ({ gateway, streamCount }) => {
  const canEditGateways = usePermissionCheck('gateways.edit');
  const canRemoveGateways = usePermissionCheck('gateways.remove');
  return (
    <Item variant="outline">
      <ItemMedia variant="icon">
        <CloudIcon />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="max-w-full">
          <span className="truncate">{gateway.name}</span>
        </ItemTitle>
        <ItemDescription>
          {gatewayKindLabelOf(gateway.kind)} · Internet · {counted(streamCount, 'stream')}
        </ItemDescription>
      </ItemContent>
      {(canEditGateways || canRemoveGateways) && (
        <ItemActions>
          {canEditGateways && <EditCloudflareMoqDialog gateway={gateway} />}
          {canRemoveGateways && <DeleteGatewayDialog gateway={gateway} />}
        </ItemActions>
      )}
    </Item>
  );
};

interface GatewayRowProps {
  gateway: ListedGateway;
  networks: Network[];
  streamCount: number;
  /** The agent running it, if any. */
  runner: Device | undefined;
}

/**
 * One of the organisation's gateways: where it is, how many streams it carries, the hostname it is reached at, and who
 * runs it. Where it is reachable right now, and what its settings override, open below it on demand.
 */
const GatewayRow: FC<GatewayRowProps> = ({ gateway, networks, streamCount, runner }) => {
  const canEditGateways = usePermissionCheck('gateways.edit');
  const canRemoveGateways = usePermissionCheck('gateways.remove');
  return (
    <Collapsible render={<Item variant="outline" />}>
      <ItemMedia variant="icon">
        <ShareNetworkIcon />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="max-w-full">
          <span className="truncate">{gateway.name}</span>
        </ItemTitle>
        <ItemDescription>
          {gatewayKindLabelOf(gateway.kind)} · {networkNameOf(networks, gateway.networkId)} ·{' '}
          {counted(streamCount, 'stream')}
        </ItemDescription>
        {'tls' in gateway && <GatewayHostname tls={gateway.tls} />}
      </ItemContent>
      {(canEditGateways || canRemoveGateways) && (
        <ItemActions>
          {canEditGateways && <EditGatewayDialog gateway={gateway} networks={networks} />}
          {canRemoveGateways && <DeleteGatewayDialog gateway={gateway} />}
        </ItemActions>
      )}
      <ItemFooter className="gap-3 border-t border-border pt-2.5">
        <span className="flex min-w-0 items-center gap-3">
          <span className="text-custom-12 text-custom-text-secondary">Run by</span>
          {runner ? (
            <>
              <span className="truncate text-custom-12 text-foreground">{runner.name}</span>
              <SubjectHealth subjectId={deviceSubjectId(runner.id)} />
            </>
          ) : (
            <span className="text-custom-12 text-custom-text-secondary">No active connector on its network</span>
          )}
        </span>
        <CollapsibleTrigger render={<Button variant="ghost" size="sm" className="group/trigger" />}>
          Where it’s reachable
          <CaretDownIcon className="transition-transform group-data-panel-open/trigger:rotate-180" />
        </CollapsibleTrigger>
      </ItemFooter>
      <CollapsibleContent className="flex basis-full flex-col gap-4 pt-2">
        <GatewayEndpoints gatewayId={gateway.id} />
        <GatewayOverrides gateway={gateway} />
      </CollapsibleContent>
    </Collapsible>
  );
};

interface GatewayOverridesProps {
  gateway: ListedGateway;
}

/** The URLs the gateway's settings use in place of what its agent registers, if any. */
const GatewayOverrides: FC<GatewayOverridesProps> = ({ gateway }) => {
  const overrides = gatewayOverridesOf(gateway);
  if (overrides.length === 0) {
    return (
      <p className="text-custom-12 text-custom-text-secondary">
        No URL overrides: it uses what its connector registers.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-custom-12 text-custom-text-secondary">
        Its settings use these in place of what its connector registers:
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1">
        {overrides.map(override => (
          <div key={override.protocol} className="contents">
            <dt className="text-custom-12 text-custom-text-secondary">{override.label}</dt>
            <dd className="truncate font-mono text-custom-12 text-foreground" title={override.url}>
              {override.url}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
};
