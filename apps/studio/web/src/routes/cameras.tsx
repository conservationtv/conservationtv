import { Suspense, type FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { Link, Outlet } from 'react-router';
import { PlusIcon, UploadSimpleIcon, VideoCameraIcon } from '@phosphor-icons/react';
import type { Camera } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';

import type { Route } from './+types/cameras';
import { Permitted } from '@/components/app/organisation';
import { CameraStateBadge } from '@/components/cameras/camera-state-badge';
import { cameraStateDetailsOf } from '@/components/cameras/cameras';
import {
  BackLink,
  Page,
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
import { PageLoading } from '@/components/common/page-loading';
import { SubjectHealth } from '@/components/devices/subject-health';
import { deviceSubjectId } from '@/components/devices/subjects';
import { CTVMoQPreview } from '@/components/streams/ctv-moq-preview';
import { SyncGroup } from '@/components/streams/sync-group';
import {
  StreamCard,
  StreamCardChart,
  StreamCardNote,
  StreamCardTitle,
  StreamGrid
} from '@/components/streams/stream-card';
import { BitrateChartPlaceholder } from '@/components/streams/stream-chart';
import { STREAM_LINES } from '@/components/streams/stream-charts';
import { StreamCode } from '@/components/streams/stream-code';
import { streamPageOf, type PageStream } from '@/components/streams/stream-page';
import { TopologyDiagram } from '@/components/streams/stream-topology';
import { subjectStatusesOf } from '@/components/streams/topology';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import type { RouteHandle } from '@/lib/page-prefetch';
import { cameraListQueryOptions } from '@/queries/cameras';
import { deviceListQueryOptions } from '@/queries/devices';
import { gatewayListQueryOptions } from '@/queries/gateways';
import { networkListQueryOptions } from '@/queries/networks';
import { organisationStatusQueryOptions } from '@/queries/organisations';
import { streamListQueryOptions } from '@/queries/streams';

export const meta: Route.MetaFunction = () => [{ title: 'Cameras · conservation.tv studio' }];

/** What the page reads as it opens, started from a link to it before it is pressed (page-prefetch.ts). */
export const handle = {
  prefetch: ({ queryClient, params }) => {
    const { organisationId } = params;
    void queryClient.prefetchQuery(cameraListQueryOptions(organisationId));
    void queryClient.prefetchQuery(streamListQueryOptions(organisationId));
    void queryClient.prefetchQuery(deviceListQueryOptions(organisationId));
    void queryClient.prefetchQuery(gatewayListQueryOptions(organisationId));
    void queryClient.prefetchQuery(networkListQueryOptions(organisationId));
    void queryClient.prefetchQuery(organisationStatusQueryOptions(organisationId));
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

/**
 * An organisation's live pictures. A camera comes with its stream, so each camera is shown as its stream is: what it
 * sees, its traffic, and how it is delivered. Streams that are published to instead (a phone, a backpack, an encoder)
 * have no camera, and are listed after. Everyone reads them; administrators add cameras here, and change or remove
 * each on its own page.
 */
const CamerasRoute: FC = () => {
  return (
    <Page>
      <BackLink to="..">Overview</BackLink>
      <PageHeader>
        <PageHeading>
          <PageTitle>Cameras</PageTitle>
          <PageDescription>
            Every camera, with its live picture and how it is delivered: across its network, and out to conservation.tv.
          </PageDescription>
        </PageHeading>
        <Suspense fallback={null}>
          <Permitted to={['cameras.create', 'devices.create']}>
            <PageActions>
              <Button nativeButton={false} render={<Link to="new" />}>
                <PlusIcon />
                Add camera
              </Button>
            </PageActions>
          </Permitted>
        </Suspense>
      </PageHeader>
      <Suspense fallback={<PageLoading />}>
        <CameraStreams />
      </Suspense>
      {/* A dialog routed over the page, such as adding one: `new`. */}
      <Outlet />
    </Page>
  );
};

export default CamerasRoute;

/** The cameras, each as its stream, then the streams that are published to: everything but their charts, read at once. */
const CameraStreams: FC = () => {
  const organisationId = useOrganisationId();
  const canCreateCameras = usePermissionCheck('cameras.create', 'devices.create');
  const canCreateStreams = usePermissionCheck('streams.create', 'exposures.create');
  const [streamsQuery, camerasQuery, devicesQuery, gatewaysQuery, networksQuery, statusQuery] = useSuspenseQueries({
    queries: [
      streamListQueryOptions(organisationId),
      cameraListQueryOptions(organisationId),
      deviceListQueryOptions(organisationId),
      gatewayListQueryOptions(organisationId),
      networkListQueryOptions(organisationId),
      { ...organisationStatusQueryOptions(organisationId), select: subjectStatusesOf }
    ]
  });
  const cameras = camerasQuery.data;
  const { active, inactive } = streamPageOf({
    streams: streamsQuery.data,
    cameras,
    devices: devicesQuery.data,
    gateways: gatewaysQuery.data,
    networks: networksQuery.data,
    statuses: statusQuery.data
  });
  const streams = [...active, ...inactive];
  const published = streams.filter(stream => stream.sourceDeviceId === null);
  return (
    <>
      {cameras.length > 0 ? (
        // Every camera's picture shows the same moment of capture.
        <SyncGroup>
          <StreamGrid>
            {cameras.map(camera => (
              <CameraItem
                key={camera.id}
                camera={camera}
                stream={streams.find(stream => stream.sourceDeviceId === camera.id)}
              />
            ))}
          </StreamGrid>
        </SyncGroup>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <VideoCameraIcon />
            </EmptyMedia>
            <EmptyTitle>No cameras yet</EmptyTitle>
            <EmptyDescription>
              {canCreateCameras
                ? 'Add a camera by its address on your network. Its stream is made with it, and sent to conservation.tv.'
                : 'An administrator adds cameras, by their address on the network.'}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {(published.length > 0 || canCreateStreams) && (
        <Section>
          <SectionHeader>
            <SectionHeading>
              <SectionTitle>Published streams</SectionTitle>
              <SectionDescription>
                Streams with no camera of their own: whatever is sent to them, from a phone, a backpack or an encoder.
              </SectionDescription>
            </SectionHeading>
            {canCreateStreams && (
              <Button variant="outline" nativeButton={false} render={<Link to="../streams/new" relative="path" />}>
                <PlusIcon />
                New published stream
              </Button>
            )}
          </SectionHeader>
          {published.length > 0 ? (
            <StreamGrid>
              {published.map(stream => (
                <PublishedItem key={stream.id} stream={stream} />
              ))}
            </StreamGrid>
          ) : (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <UploadSimpleIcon />
                </EmptyMedia>
                <EmptyTitle>No published streams</EmptyTitle>
                <EmptyDescription>Going live from a browser makes one for you.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </Section>
      )}
    </>
  );
};

interface StreamBodyProps {
  stream: PageStream;
}

/** What a stream's card shows under its title: its picture, its traffic, and how it is delivered. */
const StreamBody: FC<StreamBodyProps> = ({ stream }) => {
  return (
    <>
      <CTVMoQPreview stream={stream.id} />
      <Suspense fallback={<BitrateChartPlaceholder lines={STREAM_LINES} />}>
        <StreamCardChart stream={stream} />
      </Suspense>
      {stream.topology.nodes.length > 0 ? (
        <TopologyDiagram topology={stream.topology} statuses={stream.statuses} />
      ) : (
        <StreamCardNote>No delivery set up yet.</StreamCardNote>
      )}
    </>
  );
};

interface CameraItemProps {
  camera: Camera;
  /** The stream the camera came with: undefined for a camera whose stream was removed, or made before it had one. */
  stream: PageStream | undefined;
}

/** A camera's card, opening its page: its health and state, then its stream. */
const CameraItem: FC<CameraItemProps> = ({ camera, stream }) => {
  return (
    <StreamCard>
      <StreamCardTitle className="flex min-w-0 items-center gap-2">
        {stream?.code && <StreamCode>{stream.code}</StreamCode>}
        <Link to={camera.id} className="truncate hover:underline hover:underline-offset-4">
          {camera.device?.name ?? 'Unnamed camera'}
        </Link>
        <CameraStateBadge state={camera.state} />
        <span className="ml-auto">
          <SubjectHealth subjectId={deviceSubjectId(camera.id)} />
        </span>
      </StreamCardTitle>
      {camera.state !== 'enabled' && <StreamCardNote>{cameraStateDetailsOf(camera.state).description}</StreamCardNote>}
      {stream ? (
        <StreamBody stream={stream} />
      ) : (
        <StreamCardNote>It has no stream: add one on its page.</StreamCardNote>
      )}
    </StreamCard>
  );
};

interface PublishedItemProps {
  stream: PageStream;
}

/** A published stream's card, opening its page. */
const PublishedItem: FC<PublishedItemProps> = ({ stream }) => {
  return (
    <StreamCard>
      <StreamCardTitle className="flex min-w-0 items-center gap-2">
        {stream.code && <StreamCode>{stream.code}</StreamCode>}
        <Link
          to={`../streams/${stream.id}`}
          relative="path"
          className="truncate hover:underline hover:underline-offset-4"
        >
          {stream.name}
        </Link>
      </StreamCardTitle>
      <StreamBody stream={stream} />
    </StreamCard>
  );
};
