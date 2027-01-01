import { Suspense, type FC, type ReactNode } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { Link } from 'react-router';
import { ArrowsOutIcon, VideoCameraIcon } from '@phosphor-icons/react';
import type { Camera, Network, Stream } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle
} from '@conservationtv/ui/components/item';

import type { Route } from './+types/camera';
import { PinButton } from '@/components/app/pins';
import { CameraDeck, CameraOperation } from '@/components/cameras/deck/camera-deck';
import { CameraAliasesDialog } from '@/components/cameras/camera-aliases-dialog';
import { ClearCredentialsDialog, ReplaceCredentialsDialog } from '@/components/cameras/camera-credentials-dialogs';
import { CameraSettingsDialog } from '@/components/cameras/camera-settings-dialog';
import { CameraDelivery } from '@/components/cameras/camera-delivery';
import { CameraStateBadge } from '@/components/cameras/camera-state-badge';
import { CameraStateSelect } from '@/components/cameras/camera-state-select';
import { cameraChatNamesOf, cameraDriverLabelOf, cameraStateDetailsOf } from '@/components/cameras/cameras';
import { DeleteCameraDialog } from '@/components/cameras/delete-camera-dialog';
import { CopyButton } from '@conservationtv/ui/common/copy-button';
import {
  Fact,
  FactLabel,
  Facts,
  FactValue,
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
import { DeviceAddresses } from '@/components/devices/device-addresses';
import { networkNameOf } from '@/components/devices/devices';
import { EditDeviceDialog } from '@/components/devices/edit-device-dialog';
import { SubjectHealth } from '@/components/devices/subject-health';
import { deviceSubjectId } from '@/components/devices/subjects';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { formatDate, shortPublicId } from '@/lib/format';
import { cameraListQueryOptions } from '@/queries/cameras';
import { networkListQueryOptions } from '@/queries/networks';
import { organisationStatusQueryOptions } from '@/queries/organisations';
import { streamListQueryOptions } from '@/queries/streams';

export const meta: Route.MetaFunction = () => [{ title: 'Camera · conservation.tv studio' }];

/**
 * One camera: how it is doing, what it sees through the first stream it feeds with its presets beneath, where it is
 * and how it is reached. Its administrators move it, on its picture, by hand and to its presets, through the agent
 * that reaches it; rename and move it between networks, change how it is reached and what chat calls it, replace its
 * credentials, change its state, and remove it. The camera is read from the organisation's list, which the cameras
 * page has usually loaded already.
 */
const CameraRoute: FC<Route.ComponentProps> = ({ params }) => {
  return (
    <Page>
      <BackLink to=".." relative="path">
        Cameras
      </BackLink>
      <Suspense fallback={<PageLoading />}>
        <CameraView cameraId={params.cameraId} />
      </Suspense>
    </Page>
  );
};

interface CameraViewProps {
  cameraId: string;
}

/** The camera, under the page's way back: its picture and controls, what it is, and managing it; or that it is gone. */
const CameraView: FC<CameraViewProps> = ({ cameraId }) => {
  const organisationId = useOrganisationId();
  const [cameraQuery, networksQuery, streamsQuery] = useSuspenseQueries({
    queries: [
      {
        ...cameraListQueryOptions(organisationId),
        select: (cameras: Camera[]) => cameras.find(camera => camera.id === cameraId)
      },
      networkListQueryOptions(organisationId),
      {
        ...streamListQueryOptions(organisationId),
        select: (streams: Stream[]) => streams.filter(stream => stream.sourceDeviceId === cameraId)
      },
      // What the camera's health reads (SubjectHealth), loaded with the page.
      organisationStatusQueryOptions(organisationId)
    ]
  });
  const camera = cameraQuery.data;
  if (!camera) return <CameraNotFound />;
  const name = camera.device?.name ?? 'Unnamed camera';
  const streams = streamsQuery.data;
  const first = streams[0];
  return (
    <>
      <PageHeader className="-mt-4">
        <PageHeading>
          <div className="flex min-w-0 items-center gap-3">
            <PageTitle className="truncate">{name}</PageTitle>
            <SubjectHealth subjectId={deviceSubjectId(cameraId)} />
          </div>
          <PageDescription className="flex items-center gap-2">
            <CameraStateBadge state={camera.state} />
            {cameraStateDetailsOf(camera.state).description}
          </PageDescription>
        </PageHeading>
        <PageActions>
          <Button
            variant="outline"
            size="sm"
            nativeButton={false}
            render={<Link to={`../../controls?camera=${camera.id}`} relative="path" />}
          >
            <ArrowsOutIcon />
            Controls
          </Button>
          <PinButton label={name} kind="camera" />
        </PageActions>
      </PageHeader>
      {/* Keyed by the camera: the page stays mounted from one camera to the next, and a session is one camera's. */}
      <CameraOperation key={camera.id} cameraId={camera.id}>
        <Section>
          <CameraDeck camera={camera} name={name} stream={first} />
          {first && <StreamLinks streams={streams} />}
        </Section>
      </CameraOperation>
      <CameraDelivery streams={streams} />
      <CameraFacts camera={camera} name={name} networks={networksQuery.data} streams={streams} />
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Reported addresses</SectionTitle>
            <SectionDescription>
              Where the camera last said it can be reached on its network. Most cameras don’t say: they’re reached at
              the address above.
            </SectionDescription>
          </SectionHeading>
        </SectionHeader>
        <DeviceAddresses deviceId={camera.id} />
      </Section>
      <CameraManagement camera={camera} name={name} networks={networksQuery.data} />
    </>
  );
};

export default CameraRoute;

/** In place of a camera that isn't in the organisation: deleted, or never there. */
const CameraNotFound: FC = () => {
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <VideoCameraIcon />
        </EmptyMedia>
        <EmptyTitle>Camera not found</EmptyTitle>
        <EmptyDescription>It may have been deleted, or it belongs to another organisation.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
};

interface StreamLinksProps {
  /** The streams the camera feeds; the preview plays the first. */
  streams: Stream[];
}

/** Under the preview: which stream it plays, and the camera's other streams. */
const StreamLinks: FC<StreamLinksProps> = ({ streams }) => {
  const organisationId = useOrganisationId();
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-custom-12 text-custom-text-secondary">
      {streams.length === 1 ? 'Live from its stream' : 'Live from the first of its streams'}
      {streams.map(stream => (
        <Link
          key={stream.id}
          to={`/organisations/${organisationId}/streams/${stream.id}`}
          className="text-foreground underline-offset-2 hover:underline"
        >
          {stream.name}
        </Link>
      ))}
    </p>
  );
};

interface CameraFactsProps {
  camera: Camera;
  /** What the camera is called: one of the names chat finds it by. */
  name: string;
  networks: Network[];
  streams: Stream[];
}

/** What the camera is, where it is, and how it is reached. Never its credentials, which are never read back. */
const CameraFacts: FC<CameraFactsProps> = ({ camera, name, networks, streams }) => {
  const settings = camera.settings;
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>About</SectionTitle>
        </SectionHeading>
      </SectionHeader>
      <Facts>
        <Fact>
          <FactLabel>Driver</FactLabel>
          <FactValue>{cameraDriverLabelOf(settings.driver)}</FactValue>
        </Fact>
        {settings.driver === 'axis' ? (
          <>
            <TextFact label="Web address" value={settings.host} />
            <TextFact label="RTSP port" value={String(settings.rtspPort ?? 554)} />
            <TextFact label="Resolutions" value={settings.resolutions.join(', ')} />
          </>
        ) : (
          <TextFact label="Stream URL" value={settings.url} />
        )}
        <TextFact label="Network" value={networkNameOf(networks, camera.device?.networkId ?? null)} />
        <TextFact label="Streams" value={streams.length > 0 ? String(streams.length) : 'None yet'} />
        <TextFact
          label="In chat"
          value={cameraChatNamesOf(name, camera.aliases).join(', ') || 'No name chat can use'}
        />
        {camera.device && (
          <>
            <Fact>
              <FactLabel>Public ID</FactLabel>
              <FactValue className="flex items-center gap-1">
                <span className="truncate font-mono text-custom-12" title={camera.device.publicId}>
                  {shortPublicId(camera.device.publicId)}
                </span>
                <CopyButton value={camera.device.publicId} label="Copy public ID" />
              </FactValue>
            </Fact>
            <TextFact label="Added" value={formatDate(camera.device.createdAt)} />
          </>
        )}
      </Facts>
    </Section>
  );
};

interface TextFactProps {
  label: ReactNode;
  /** The value, shown whole on hover where it is cut short. */
  value: string;
}

const TextFact: FC<TextFactProps> = ({ label, value }) => {
  return (
    <Fact>
      <FactLabel>{label}</FactLabel>
      <FactValue title={value}>{value}</FactValue>
    </Fact>
  );
};

interface CameraManagementProps {
  camera: Camera;
  name: string;
  networks: Network[];
}

/**
 * What may be changed about the camera, each beside what it does, for those who may: its name and network are its
 * device's, the rest the camera's own, and deleting it deletes its device too. Nothing for anyone who may do none.
 */
const CameraManagement: FC<CameraManagementProps> = ({ camera, name, networks }) => {
  const canEditDevices = usePermissionCheck('devices.edit');
  const canEditCameras = usePermissionCheck('cameras.edit');
  const canRemoveCameras = usePermissionCheck('cameras.remove', 'devices.remove');
  if (!canEditDevices && !canEditCameras && !canRemoveCameras) return null;
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Manage</SectionTitle>
        </SectionHeading>
      </SectionHeader>
      <ItemGroup className="gap-2">
        {canEditDevices && (
          <Item variant="outline">
            <ItemContent>
              <ItemTitle>Name and network</ItemTitle>
              <ItemDescription>
                {name} · {networkNameOf(networks, camera.device?.networkId ?? null)}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              {camera.device && (
                <EditDeviceDialog
                  device={{ id: camera.id, kind: 'camera', name, networkId: camera.device.networkId }}
                  networks={networks}
                />
              )}
            </ItemActions>
          </Item>
        )}
        {canEditCameras && <CameraSettingsItems camera={camera} name={name} />}
        {canRemoveCameras && (
          <Item variant="outline">
            <ItemContent>
              <ItemTitle>Delete camera</ItemTitle>
              <ItemDescription>Once no stream starts from it.</ItemDescription>
            </ItemContent>
            <ItemActions>
              <DeleteCameraDialog cameraId={camera.id} name={name} />
            </ItemActions>
          </Item>
        )}
      </ItemGroup>
    </Section>
  );
};

interface CameraSettingsItemsProps {
  camera: Camera;
  name: string;
}

/** What is the camera's own to change, as its management rows: how it is reached, its names, credentials and state. */
const CameraSettingsItems: FC<CameraSettingsItemsProps> = ({ camera, name }) => {
  return (
    <>
      <Item variant="outline">
        <ItemContent>
          <ItemTitle>How it’s reached</ItemTitle>
          <ItemDescription>Its driver, and the address its network’s connector pulls from.</ItemDescription>
        </ItemContent>
        <ItemActions>
          <CameraSettingsDialog camera={camera} name={name} />
        </ItemActions>
      </Item>
      <Item variant="outline">
        <ItemContent>
          <ItemTitle>Names in chat</ItemTitle>
          <ItemDescription>
            {camera.aliases.length > 0
              ? `Also called ${camera.aliases.join(', ')}.`
              : 'Chat commands find it by its name alone.'}
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <CameraAliasesDialog camera={camera} name={name} />
        </ItemActions>
      </Item>
      <Item variant="outline">
        <ItemContent>
          <ItemTitle>Credentials</ItemTitle>
          <ItemDescription>
            Kept encrypted and never shown. Replace them, or clear them if it needs none.
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <ClearCredentialsDialog cameraId={camera.id} name={name} />
          <ReplaceCredentialsDialog cameraId={camera.id} name={name} />
        </ItemActions>
      </Item>
      <Item variant="outline">
        <ItemContent>
          <ItemTitle>State</ItemTitle>
          <ItemDescription>Only an enabled camera feeds its streams.</ItemDescription>
        </ItemContent>
        <ItemActions className="flex-col items-end">
          <CameraStateSelect camera={camera} name={name} />
        </ItemActions>
      </Item>
    </>
  );
};
