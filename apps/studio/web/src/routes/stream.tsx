import { Suspense, useState, type FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { NetworkIcon, PlayIcon, RecordIcon, VideoCameraIcon, XIcon } from '@phosphor-icons/react';
import { useLocation } from 'react-router';
import { parseAsBoolean, useQueryState } from 'nuqs';
import { z } from 'zod';
import type { Camera, Device, Stream } from '@conservationtv/studio-sdk';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@conservationtv/ui/components/alert';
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
import { Tabs, TabsContent } from '@conservationtv/ui/components/tabs';

import type { Route } from './+types/stream';
import { PinButton } from '@/components/app/pins';
import {
  Fact,
  FactLabel,
  Facts,
  FactValue,
  BackLink,
  Page,
  PageActions,
  PageHeader,
  PageHeading,
  PageTitle,
  Section,
  SectionDescription,
  SectionHeader,
  SectionHeading,
  SectionTitle
} from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import {
  PageTabsActionLabel,
  PageTabsActions,
  PageTabsBar,
  PageTabsList,
  PageTabsTrigger
} from '@/components/common/page-tabs';
import { StatusLabel } from '@/components/common/status';
import { CTVMoQPreview } from '@/components/streams/ctv-moq-preview';
import {
  DeliveryGroup,
  DeliveryGroupHeading,
  DeliveryRow,
  DeliveryRows,
  DeliverySummary
} from '@/components/streams/delivery-list';
import {
  AddExposureDialog,
  DeleteExposureDialog,
  EditExposureDialog,
  type ExposureChoices
} from '@/components/streams/exposure-dialogs';
import { CONSERVATIONTV_GATEWAY, gatewayNameOf } from '@/components/gateways/gateways';
import { LegNote } from '@/components/plan/leg-note';
import { RouteList } from '@/components/plan/route-list';
import type { PlanNames } from '@/components/plan/words';
import { ConnectPanel } from '@/components/streams/connect-panel';
import { LocalRead } from '@/components/streams/local-read';
import { MoqRead } from '@/components/streams/output-read';
import { AddRecorderDialog, DeleteRecorderDialog, EditRecorderDialog } from '@/components/streams/recorder-dialogs';
import { BitrateChartLegend, BitrateChartPlaceholder } from '@/components/streams/stream-chart';
import { STREAM_LINES } from '@/components/streams/stream-charts';
import { streamDetailOf, type Delivery, type StreamDetail } from '@/components/streams/stream-detail';
import { StreamCode } from '@/components/streams/stream-code';
import { DeleteStreamDialog, RenameStreamDialog, SourceSelect } from '@/components/streams/stream-dialogs';
import { TopologyDiagram } from '@/components/streams/stream-topology';
import { StreamTrafficChart } from '@/components/streams/stream-traffic';
import { isGoingOut, subjectStatusesOf } from '@/components/streams/topology';
import { useTabsQuery } from '@/hooks/use-tabs-query';
import { useIsAdministrator, useOrganisationId } from '@/hooks/use-organisation';
import { formatDate } from '@/lib/format';
import { cameraListQueryOptions } from '@/queries/cameras';
import { deviceListQueryOptions } from '@/queries/devices';
import { gatewayListQueryOptions } from '@/queries/gateways';
import { networkListQueryOptions } from '@/queries/networks';
import { gatewayRecordsOf, holdsOne, legsOf, planQueryOptions, type Leg, type Plan } from '@/queries/plan';
import { exposureReadQueryOptions, moqReadQueryOptions, streamListQueryOptions } from '@/queries/streams';
import { organisationStatusQueryOptions } from '@/queries/organisations';

export const meta: Route.MetaFunction = () => [{ title: 'Stream · conservation.tv studio' }];

/**
 * One stream: how it is delivered (its source, then each gateway it goes to, on its networks and the internet), what
 * records it, where it can be watched from outside, and its traffic. Everyone reads it; administrators change it.
 */
const StreamRoute: FC<Route.ComponentProps> = ({ params }) => {
  return (
    <Page className="gap-6">
      <BackLink to=".." relative="path">
        Streams
      </BackLink>
      <Suspense fallback={<PageLoading />}>
        <StreamView streamId={params.streamId} />
      </Suspense>
    </Page>
  );
};

export default StreamRoute;

interface StreamViewProps {
  streamId: string;
}

/** The stream and everything it names, read at once from the organisation's lists, then laid out in render. */
const StreamView: FC<StreamViewProps> = ({ streamId }) => {
  const organisationId = useOrganisationId();
  const [streamQuery, camerasQuery, devicesQuery, gatewaysQuery, networksQuery, statusQuery, planQuery] =
    useSuspenseQueries({
      queries: [
        {
          ...streamListQueryOptions(organisationId),
          select: (streams: Stream[]) => streams.find(stream => stream.id === streamId)
        },
        cameraListQueryOptions(organisationId),
        deviceListQueryOptions(organisationId),
        gatewayListQueryOptions(organisationId),
        networkListQueryOptions(organisationId),
        { ...organisationStatusQueryOptions(organisationId), select: subjectStatusesOf },
        planQueryOptions(organisationId)
      ]
    });
  const stream = streamQuery.data;
  if (!stream) return <StreamNotFound />;
  const detail = streamDetailOf({
    stream,
    cameras: camerasQuery.data,
    devices: devicesQuery.data,
    gateways: gatewaysQuery.data,
    networks: networksQuery.data,
    statuses: statusQuery.data
  });
  const choices: ExposureChoices = {
    stream,
    gateways: gatewaysQuery.data,
    networks: networksQuery.data,
    devices: devicesQuery.data,
    sourceName: detail.source?.name,
    records: gatewayRecordsOf(planQuery.data)
  };
  const planned: PlannedStream = {
    legs: legsOf(planQuery.data, 'stream', stream.id),
    names: planNamesOf(planQuery.data, devicesQuery.data, stream)
  };
  return (
    <>
      <PageHeader className="items-center">
        <PageHeading className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
          <PageTitle className="min-w-0 truncate">{stream.name}</PageTitle>
          <StatusLabel status={detail.liveness.status} className="text-custom-13">
            {detail.liveness.label}
          </StatusLabel>
        </PageHeading>
        <PageActions>
          <PinButton label={stream.name} kind="stream" />
        </PageActions>
      </PageHeader>
      <DeliveryFailureNote />
      <StreamTabs detail={detail} choices={choices} cameras={camerasQuery.data} planned={planned} />
    </>
  );
};

/** The stream's part of the plan: the leg into each of its deliveries, and what the plan's IDs are called. */
interface PlannedStream {
  legs: Map<string, Leg>;
  names: PlanNames;
}

/** What the plan's IDs are called on this page: devices and gateways by name, each delivery for its gateway. */
function planNamesOf(plan: Plan, devices: Device[], stream: Stream): PlanNames {
  const gateways = new Map(plan.gateways.map(gateway => [gateway.id, gateway.name]));
  return new Map([
    ...devices.map(device => [device.id, device.name] as const),
    ...gateways,
    ...stream.exposures.map(exposure => [exposure.id, gateways.get(exposure.gatewayId) ?? 'Unknown gateway'] as const)
  ]);
}

/** What the new-stream page passes on when a delivery it asked for was refused after the stream was made. */
const DeliveryFailureSchema = z.object({ deliveryFailure: z.string() });
type DeliveryFailure = z.output<typeof DeliveryFailureSchema>;

/** Says which delivery the new-stream page couldn't make, and why, until it is dismissed or the page is left. */
const DeliveryFailureNote: FC = () => {
  const location = useLocation();
  const [dismissed, setDismissed] = useState(false);
  const parsed = DeliveryFailureSchema.safeParse(location.state);
  if (!parsed.success || dismissed) return null;
  const failure: DeliveryFailure = parsed.data;
  return (
    <Alert variant="destructive">
      <AlertTitle>The stream was made, but not all of its deliveries</AlertTitle>
      <AlertDescription>{failure.deliveryFailure} Add the rest from Configuration below.</AlertDescription>
      <AlertAction>
        <Button variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={() => setDismissed(true)}>
          <XIcon />
        </Button>
      </AlertAction>
    </Alert>
  );
};

/** An ID that names no stream of this organisation: deleted, or never one. */
const StreamNotFound: FC = () => {
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <VideoCameraIcon />
        </EmptyMedia>
        <EmptyTitle>Stream not found</EmptyTitle>
        <EmptyDescription>It may have been deleted, or it belongs to another organisation.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
};

interface StreamTabsProps {
  detail: StreamDetail;
  choices: ExposureChoices;
  cameras: Camera[];
  planned: PlannedStream;
}

/** Whether the live preview is open, as `?watch=true` in its address, so a link can open the stream playing. */
const watchParser = parseAsBoolean.withDefault(false);

/**
 * Configuration, recording, how it is published to (Connect) and how it is read (Outputs), under line tabs, with the
 * live preview a button away at the row's end.
 */
const StreamTabs: FC<StreamTabsProps> = ({ detail, choices, cameras, planned }) => {
  const tabs = useTabsQuery('tab', ['configuration', 'recording', 'connect', 'outputs']);
  const [watching, setWatching] = useQueryState('watch', watchParser);
  return (
    <Tabs {...tabs} className="gap-8">
      <PageTabsBar>
        <PageTabsList>
          <PageTabsTrigger value="configuration">Configuration</PageTabsTrigger>
          <PageTabsTrigger value="recording">
            Recording
            {detail.stream.recorders.length > 0 && (
              <span className="text-muted-foreground tabular-nums">{detail.stream.recorders.length}</span>
            )}
          </PageTabsTrigger>
          <PageTabsTrigger value="connect">Connect</PageTabsTrigger>
          <PageTabsTrigger value="outputs">Outputs</PageTabsTrigger>
        </PageTabsList>
        <PageTabsActions>
          <Button variant="ghost" size="sm" aria-pressed={watching} onClick={() => setWatching(!watching)}>
            {watching ? <XIcon /> : <PlayIcon />}
            <PageTabsActionLabel>{watching ? 'Close preview' : 'Watch live'}</PageTabsActionLabel>
          </Button>
        </PageTabsActions>
      </PageTabsBar>
      {watching && (
        <div
          ref={element => element?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })}
          className="flex w-full max-w-3xl flex-col gap-2 self-center"
        >
          <CTVMoQPreview stream={detail.stream.id} />
          {!isGoingOut(detail.liveness.status) && (
            <p className="text-custom-12 text-muted-foreground">
              Nothing reports this stream as live, so the picture may stay dark.
            </p>
          )}
        </div>
      )}
      <TabsContent value="configuration" className="flex flex-col gap-12">
        <ConfigurationPanel detail={detail} choices={choices} cameras={cameras} planned={planned} />
      </TabsContent>
      <TabsContent value="recording">
        <RecordingPanel detail={detail} />
      </TabsContent>
      <TabsContent value="connect">
        <ConnectPanel
          deliveries={detail.sections.flatMap(section => section.deliveries)}
          choices={choices}
          names={planned.names}
        />
      </TabsContent>
      <TabsContent value="outputs">
        <OutputsPanel detail={detail} names={planned.names} />
      </TabsContent>
    </Tabs>
  );
};

interface StreamSourceProps {
  detail: StreamDetail;
  cameras: Camera[];
}

/**
 * Where the stream comes from. A stream is made as a camera's or as one published to, and stays that, so an
 * administrator swaps a camera's stream to another camera and nothing else; anyone else reads what it is.
 */
const StreamSource: FC<StreamSourceProps> = ({ detail, cameras }) => {
  const administrator = useIsAdministrator();
  const { stream, source } = detail;
  if (administrator && stream.sourceDeviceId !== null) {
    return <SourceSelect stream={stream} cameras={cameras} source={source} />;
  }
  return source?.name ?? 'None: published to it';
};

interface DeliveryActionsProps {
  choices: ExposureChoices;
  delivery: Delivery;
}

/**
 * What an administrator does to a delivery: change what feeds it and who sends it, or remove it. One at a gateway that
 * holds one signal is only what is published to it, so nothing about it changes: it is only removed.
 */
const DeliveryActions: FC<DeliveryActionsProps> = ({ choices, delivery }) => {
  const single = holdsOne(choices.records, delivery.exposure.gatewayId);
  return (
    <ItemActions>
      {!single && <EditExposureDialog choices={choices} delivery={delivery} />}
      <DeleteExposureDialog choices={choices} delivery={delivery} />
    </ItemActions>
  );
};

/** The stream's name and source, its delivery drawn and as rows to change, its traffic, and deleting it. */
const ConfigurationPanel: FC<StreamTabsProps> = ({ detail, choices, cameras, planned }) => {
  const administrator = useIsAdministrator();
  const { stream } = detail;
  return (
    <>
      <Section>
        <Facts>
          <Fact>
            <FactLabel>Name</FactLabel>
            <FactValue className="flex items-center gap-1">
              <span className="truncate">{stream.name}</span>
              {administrator && <RenameStreamDialog stream={stream} />}
            </FactValue>
          </Fact>
          <Fact>
            <FactLabel>Short code</FactLabel>
            <FactValue>
              <ShortCode code={stream.code} />
            </FactValue>
          </Fact>
          <Fact>
            <FactLabel>Source</FactLabel>
            <FactValue className="overflow-visible">
              <StreamSource detail={detail} cameras={cameras} />
            </FactValue>
          </Fact>
          <Fact>
            <FactLabel>Created</FactLabel>
            <FactValue>{formatDate(stream.createdAt)}</FactValue>
          </Fact>
        </Facts>
      </Section>
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Delivery</SectionTitle>
            <SectionDescription>
              The gateways it is sent to, on its networks and the internet, and what feeds each.
            </SectionDescription>
          </SectionHeading>
          {administrator && <AddExposureDialog choices={choices} />}
        </SectionHeader>
        {detail.topology.nodes.length > 0 && (
          <div className="rounded-xl border border-border p-5">
            <TopologyDiagram topology={detail.topology} statuses={detail.statuses} />
          </div>
        )}
        {detail.sections.length > 0 ? (
          detail.sections.map(section => (
            <DeliveryGroup key={section.networkId ?? 'internet'}>
              <DeliveryGroupHeading section={section} />
              <DeliveryRows>
                {section.deliveries.map(delivery => (
                  <DeliveryRow key={delivery.exposure.id}>
                    <DeliverySummary delivery={delivery}>
                      <LegNote leg={planned.legs.get(delivery.exposure.id)} names={planned.names} />
                    </DeliverySummary>
                    {administrator && <DeliveryActions choices={choices} delivery={delivery} />}
                  </DeliveryRow>
                ))}
              </DeliveryRows>
            </DeliveryGroup>
          ))
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>Not delivered anywhere yet</EmptyTitle>
              <EmptyDescription>
                Add a delivery to send it to a gateway on one of your networks, or to conservation.tv.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </Section>
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Traffic</SectionTitle>
            <SectionDescription>The last three hours, in bits a second.</SectionDescription>
          </SectionHeading>
          <BitrateChartLegend lines={STREAM_LINES} />
        </SectionHeader>
        {stream.exposures.length > 0 ? (
          <Suspense fallback={<BitrateChartPlaceholder lines={STREAM_LINES} className="h-52" />}>
            <StreamTrafficChart stream={stream} />
          </Suspense>
        ) : (
          <p className="text-custom-13 text-muted-foreground">
            There’s nothing to chart until it’s delivered somewhere.
          </p>
        )}
      </Section>
      {administrator && (
        <Section className="border-t border-border pt-8">
          <SectionHeader>
            <SectionHeading>
              <SectionTitle>Delete this stream</SectionTitle>
              <SectionDescription>Its deliveries and recorders go with it. Its camera stays.</SectionDescription>
            </SectionHeading>
            <DeleteStreamDialog stream={stream} />
          </SectionHeader>
        </Section>
      )}
    </>
  );
};

interface PanelProps {
  detail: StreamDetail;
}

/** The stream's recorders, which delivery each keeps, and what recording amounts to today. */
const RecordingPanel: FC<PanelProps> = ({ detail }) => {
  const administrator = useIsAdministrator();
  const { stream } = detail;
  const deliveries = detail.sections.flatMap(section => section.deliveries);
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Recorders</SectionTitle>
          <SectionDescription>
            A recorder names one delivery to keep, at the largest picture it carries. Nothing acts on recorders yet: no
            agent records, and there are no archives to play back.
          </SectionDescription>
        </SectionHeading>
        {administrator && <AddRecorderDialog streamId={stream.id} deliveries={deliveries} />}
      </SectionHeader>
      {stream.recorders.length > 0 ? (
        <ItemGroup className="gap-2">
          {stream.recorders.map(recorder => (
            <Item key={recorder.id} variant="outline">
              <ItemMedia variant="icon">
                <RecordIcon />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{deliveryName(deliveries, recorder.exposureId)}</ItemTitle>
                <ItemDescription>
                  {recorder.kind} · added {formatDate(recorder.createdAt)}
                </ItemDescription>
              </ItemContent>
              {administrator && (
                <ItemActions>
                  <EditRecorderDialog streamId={stream.id} recorder={recorder} deliveries={deliveries} />
                  <DeleteRecorderDialog streamId={stream.id} recorder={recorder} />
                </ItemActions>
              )}
            </Item>
          ))}
        </ItemGroup>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <RecordIcon />
            </EmptyMedia>
            <EmptyTitle>No recorders</EmptyTitle>
            <EmptyDescription>
              {deliveries.length > 0
                ? 'Nothing is set to be recorded.'
                : 'A recorder records a delivery, so add a delivery first.'}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </Section>
  );
};

function deliveryName(deliveries: Delivery[], exposureId: string): string {
  return deliveries.find(delivery => delivery.exposure.id === exposureId)?.name ?? 'Unknown delivery';
}

interface OutputsPanelProps extends PanelProps {
  names: PlanNames;
}

/**
 * Who can read the stream, as the plan says; then where: first from anywhere, its deliveries to gateways on the internet; then each network's own
 * delivery, which only readers on that network reach.
 */
const OutputsPanel: FC<OutputsPanelProps> = ({ detail, names }) => {
  const outputs = detail.sections.filter(section => section.networkId === null).flatMap(section => section.deliveries);
  const local = detail.sections.filter(section => section.networkId !== null && section.deliveries.length > 0);
  return (
    <div className="flex flex-col gap-10">
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Who can read it</SectionTitle>
            <SectionDescription>
              The delivery each reader would read, and by which protocol, were every delivery healthy.
            </SectionDescription>
          </SectionHeading>
        </SectionHeader>
        <RouteList streamId={detail.stream.id} names={names} />
      </Section>
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>On the internet</SectionTitle>
            <SectionDescription>
              Where the stream can be watched from outside its networks. Readers on a network can read its own gateway
              instead, below.
            </SectionDescription>
          </SectionHeading>
        </SectionHeader>
        {outputs.length > 0 ? (
          <ItemGroup className="gap-2">
            {outputs.map(output => (
              <Output key={output.exposure.id} streamId={detail.stream.id} output={output} />
            ))}
          </ItemGroup>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>Not on the internet</EmptyTitle>
              <EmptyDescription>
                It’s only on its own network. Deliver it to conservation.tv from Configuration to watch it anywhere.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </Section>
      {local.map(section => (
        <Section key={section.networkId}>
          <SectionHeader>
            <SectionHeading>
              <SectionTitle className="flex items-center gap-2">
                <NetworkIcon className="size-4 text-custom-icon-stream" aria-hidden="true" />
                On {section.label}
              </SectionTitle>
              <SectionDescription>
                Only for readers on {section.label}: its gateway is served there, at addresses the internet can’t reach.
                Each reader asks for its own short-lived token, which goes beside the address.
              </SectionDescription>
            </SectionHeading>
          </SectionHeader>
          <ItemGroup className="gap-2">
            {section.deliveries.map(delivery => (
              <LocalOutput key={delivery.exposure.id} streamId={detail.stream.id} delivery={delivery} />
            ))}
          </ItemGroup>
        </Section>
      ))}
    </div>
  );
};

interface LocalOutputProps {
  streamId: string;
  delivery: Delivery;
}

/** A delivery on a network: its gateway and health, then for a MediaMTX gateway the ways to read it. */
const LocalOutput: FC<LocalOutputProps> = ({ streamId, delivery }) => {
  const organisationId = useOrganisationId();
  if (delivery.gateway?.kind !== 'mediamtx') {
    return (
      <DeliveryRow>
        <DeliverySummary delivery={delivery} />
      </DeliveryRow>
    );
  }
  return (
    // The rule and the rows under it run to the card's edges, so the card's own padding is the summary's alone.
    <DeliveryRow className="flex-col flex-nowrap items-stretch gap-0 p-0">
      <div className="flex items-start gap-2.5 border-b border-border px-5 pt-3.5 pb-2">
        <DeliverySummary delivery={delivery} />
      </div>
      <LocalRead
        read={protocol => exposureReadQueryOptions(organisationId, streamId, delivery.exposure.id, protocol)}
        name={gatewayNameOf(delivery.gateway)}
      />
    </DeliveryRow>
  );
};

interface OutputProps {
  streamId: string;
  output: Delivery;
}

/**
 * An internet delivery: its gateway and health, then for conservation.tv how to read it, laid out as a network
 * delivery's card is.
 */
const Output: FC<OutputProps> = ({ streamId, output }) => {
  const organisationId = useOrganisationId();
  if (output.exposure.gatewayId !== CONSERVATIONTV_GATEWAY) {
    return (
      <DeliveryRow>
        <DeliverySummary delivery={output} />
      </DeliveryRow>
    );
  }
  return (
    // As LocalOutput: the rule and rows run to the card's edges, so the card's own padding is the summary's alone.
    <DeliveryRow className="flex-col flex-nowrap items-stretch gap-0 p-0">
      <div className="flex items-start gap-2.5 border-b border-border px-5 pt-3.5 pb-2">
        <DeliverySummary delivery={output} />
      </div>
      <MoqRead read={moqReadQueryOptions(organisationId, streamId, output.exposure.id)} />
    </DeliveryRow>
  );
};

interface ShortCodeProps {
  code: string | null;
}

/** A stream's short code as a chip, or that it has none. */
const ShortCode: FC<ShortCodeProps> = ({ code }) => {
  return code ? <StreamCode>{code}</StreamCode> : 'None';
};
