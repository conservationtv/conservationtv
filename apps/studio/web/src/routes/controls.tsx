import { Suspense, useDeferredValue, useEffect, useEffectEvent, useState, type FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { parseAsString, useQueryState } from 'nuqs';
import { VideoCameraIcon, VideoCameraSlashIcon } from '@phosphor-icons/react';
import type { Camera, Stream } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';
import { ScrollArea } from '@conservationtv/ui/components/scroll-area';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';
import { cn } from '@conservationtv/ui/lib/utils';

import type { Route } from './+types/controls';
import { PinButton } from '@/components/app/pins';
import { CameraDeckPanel, CameraDeckPicture, CameraOperated } from '@/components/cameras/deck/camera-deck';
import { CameraStateBadge } from '@/components/cameras/camera-state-badge';
import { createShoulderStore } from '@/components/cameras/control/drive/camera-shoulders';
import { BackLink } from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { CTVMoQPreview } from '@/components/streams/ctv-moq-preview';
import { useOrganisationId } from '@/hooks/use-organisation';
import { cameraListQueryOptions } from '@/queries/cameras';
import { streamListQueryOptions } from '@/queries/streams';
import type { RouteHandle } from '@/lib/page-prefetch';

export const meta: Route.MetaFunction = () => [{ title: 'Controls · conservation.tv studio' }];

export const handle = {
  prefetch: ({ queryClient, params }) => {
    const { organisationId } = params;
    void queryClient.prefetchQuery(cameraListQueryOptions(organisationId));
    void queryClient.prefetchQuery(streamListQueryOptions(organisationId));
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

const NUMBERED = 9;

const nameOf = (camera: Camera) => camera.device?.name ?? 'Unnamed camera';

function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

function cameraBeside(step: number, cameras: Camera[], current: Camera | undefined): Camera | undefined {
  if (step === 0 || cameras.length === 0) return undefined;
  const index = current ? cameras.indexOf(current) : 0;
  return cameras[(index + step + cameras.length) % cameras.length];
}

function cameraForKey(key: string, cameras: Camera[], current: Camera | undefined): Camera | undefined {
  if (/^[1-9]$/.test(key)) return cameras[Number(key) - 1];
  const step = key === ']' ? 1 : key === '[' ? -1 : 0;
  return cameraBeside(step, cameras, current);
}

const ControlsRoute: FC = () => {
  return createPortal(
    <div className="fixed inset-0 z-40 flex flex-col bg-background">
      <header className="flex shrink-0 items-center justify-between px-5 pt-4 pb-3">
        <BackLink className="mb-0" to=".." relative="path">
          Back
        </BackLink>
        <PinButton label="Controls" kind="camera" />
      </header>
      <Suspense fallback={<PageLoading className="flex-1" />}>
        <ControlsDesk />
      </Suspense>
    </div>,
    document.body
  );
};

const ControlsDesk: FC = () => {
  const organisationId = useOrganisationId();
  const [camerasQuery, streamsQuery] = useSuspenseQueries({
    queries: [cameraListQueryOptions(organisationId), streamListQueryOptions(organisationId)]
  });
  const cameras = camerasQuery.data;
  const streams = streamsQuery.data;
  const [selected, setSelected] = useQueryState('camera', parseAsString);
  const camera =
    cameras.find(candidate => candidate.id === selected) ??
    cameras.find(candidate => candidate.state === 'enabled') ??
    cameras[0];
  const shown = useDeferredValue(camera);
  const swapping = shown?.id !== camera?.id;
  const streamOf = (id: string) => streams.find(candidate => candidate.sourceDeviceId === id);
  const choose = (next: Camera) => void setSelected(next.id);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A bare key, outside any field: with a modifier it is the browser's, and in a field it is text.
      if (event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
      const next = cameraForKey(event.key, cameras, camera);
      if (next && next.id !== camera?.id) void setSelected(next.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cameras, camera, setSelected]);

  const [shoulders] = useState(() => createShoulderStore());
  const step = useEffectEvent((by: number) => {
    const next = cameraBeside(by, cameras, camera);
    if (next && next.id !== camera?.id) void setSelected(next.id);
  });
  useEffect(() => {
    const stepping = shoulders.on('stepped', event => step(event.by));
    shoulders.trigger.started();
    return () => {
      shoulders.trigger.stopped();
      stepping.unsubscribe();
    };
  }, [shoulders]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 px-5 pb-5 lg:flex-row">
      {shown ? (
        <div
          aria-busy={swapping}
          className={cn(
            'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card transition-opacity',
            swapping && 'opacity-60'
          )}
        >
          <CameraOperated key={shown.id} cameraId={shown.id}>
            <div className="flex min-h-40 flex-1 items-center justify-center bg-neutral-900 [container-type:size]">
              <div className="w-[min(100cqw,calc(100cqh*16/9))]">
                <CameraDeckPicture name={nameOf(shown)} stream={streamOf(shown.id)} />
              </div>
            </div>
            <div className="shrink-0">
              <CameraDeckPanel camera={shown} />
            </div>
          </CameraOperated>
        </div>
      ) : (
        <Empty className="min-w-0 flex-1 border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <VideoCameraIcon />
            </EmptyMedia>
            <EmptyTitle>No cameras yet</EmptyTitle>
            <EmptyDescription>Add a camera to the organisation, and it can be operated from here.</EmptyDescription>
          </EmptyHeader>
          <Button nativeButton={false} render={<Link to="../cameras/new" relative="path" />}>
            Add a camera
          </Button>
        </Empty>
      )}
      {cameras.length > 0 && (
        <aside className="flex max-h-44 w-full shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-card lg:max-h-none lg:w-64">
          <h2 className="flex shrink-0 items-baseline justify-between px-3 pt-3 pb-2 text-custom-12 text-custom-text-secondary">
            <span>Cameras</span>
            <span>1–9, [ ] or L1 R1 to swap</span>
          </h2>
          <ScrollArea className="min-h-0 flex-1">
            <ul className="flex w-max gap-2 px-2 pb-2 lg:w-auto lg:flex-col">
              {cameras.map((candidate, index) => (
                <li key={candidate.id} className="w-48 shrink-0 lg:w-auto">
                  <CameraChoice
                    camera={candidate}
                    stream={streamOf(candidate.id)}
                    number={index < NUMBERED ? index + 1 : undefined}
                    chosen={candidate.id === camera?.id}
                    onScreen={candidate.id === shown?.id}
                    onChoose={choose}
                  />
                </li>
              ))}
            </ul>
          </ScrollArea>
        </aside>
      )}
    </div>
  );
};

export default ControlsRoute;

interface CameraChoiceProps {
  camera: Camera;
  stream: Stream | undefined;
  number: number | undefined;
  chosen: boolean;
  onScreen: boolean;
  onChoose: (camera: Camera) => void;
}

const CameraChoice: FC<CameraChoiceProps> = ({ camera, stream, number, chosen, onScreen, onChoose }) => {
  return (
    <button
      type="button"
      aria-pressed={chosen}
      onClick={() => onChoose(camera)}
      className={cn(
        'group relative block w-full overflow-hidden rounded-lg bg-neutral-900 text-left outline-none',
        'ring-2 ring-transparent focus-visible:ring-ring',
        chosen ? 'ring-foreground' : 'hover:ring-border'
      )}
    >
      <div className="pointer-events-none aspect-video *:rounded-none">
        {stream && !onScreen ? (
          <CTVMoQPreview stream={stream.id} />
        ) : (
          <div className="flex aspect-video items-center justify-center text-custom-12 text-white/60">
            {onScreen ? 'On screen' : <VideoCameraSlashIcon className="size-5" aria-label="No picture" />}
          </div>
        )}
      </div>
      <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-linear-to-t from-black/70 to-transparent px-2 pt-5 pb-1.5 text-custom-12 text-white">
        {number !== undefined && (
          <span className="flex size-4 shrink-0 items-center justify-center rounded-sm bg-white/20 tabular-nums">
            {number}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate font-medium">{nameOf(camera)}</span>
        {camera.state !== 'enabled' && <CameraStateBadge state={camera.state} />}
      </div>
    </button>
  );
};
