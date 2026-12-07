import { Suspense, type FC, type ReactNode } from 'react';
import { useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query';
import { Badge } from '@conservationtv/ui/components/badge';
import { Button } from '@conservationtv/ui/components/button';
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from '@conservationtv/ui/components/native-select';

import { FormError } from '@/components/common/form-error';
import { StreamReachWarning } from '@/components/shows/show-reach';
import { SoundControl } from '@/components/shows/sound-control';
import { MoqPlayer } from '@/components/streams/moq-player';
import { useOrganisationId } from '@/hooks/use-organisation';
import { showQueryOptions, useMixShowStream, useUpdateShowControls, type OperatedShow } from '@/queries/shows';
import { streamListQueryOptions, streamMoqReadQueryOptions } from '@/queries/streams';

export interface ShowTakeoverProps {
  showId: string;
}

export const ShowTakeover: FC<ShowTakeoverProps> = ({ showId }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateShowControls(organisationId, showId);
  const [showQuery, streamsQuery] = useSuspenseQueries({
    queries: [showQueryOptions(organisationId, showId), streamListQueryOptions(organisationId)]
  });
  const { takeoverStreamId, takeoverLive, lineup } = showQuery.data;
  const streams = streamsQuery.data;
  const cameraIds = new Set(lineup.map(stream => stream.streamId));
  const others = streams.filter(stream => !cameraIds.has(stream.id));
  const cameras = streams.filter(stream => cameraIds.has(stream.id));
  const locked = new Set(lineup.filter(stream => stream.absence === 'locked').map(stream => stream.streamId));
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span id={`${showId}-takeover`} className="text-custom-13 text-muted-foreground">
          Takeover
        </span>
        <div className="flex items-center gap-1">
          <TakeoverState armed={takeoverStreamId !== null} live={takeoverLive} />
          {showQuery.data.takeoverMix !== null && <TakeoverSound showId={showId} mix={showQuery.data.takeoverMix} />}
        </div>
      </div>
      <NativeSelect
        className="w-full"
        aria-labelledby={`${showId}-takeover`}
        value={takeoverStreamId ?? ''}
        disabled={takeoverLive}
        onChange={event => update.mutate({ takeoverStreamId: event.target.value || null })}
      >
        <NativeSelectOption value="">Nothing armed</NativeSelectOption>
        {others.length > 0 && (
          <NativeSelectOptGroup label="Phones, PCs and OBS">
            {others.map(stream => (
              <NativeSelectOption key={stream.id} value={stream.id}>
                {optionLabel(stream)}
              </NativeSelectOption>
            ))}
          </NativeSelectOptGroup>
        )}
        {cameras.length > 0 && (
          <NativeSelectOptGroup label="Cameras, solo">
            {cameras.map(stream => (
              <NativeSelectOption key={stream.id} value={stream.id} disabled={locked.has(stream.id)}>
                {locked.has(stream.id) ? `${optionLabel(stream)} (locked)` : optionLabel(stream)}
              </NativeSelectOption>
            ))}
          </NativeSelectOptGroup>
        )}
      </NativeSelect>
      {takeoverStreamId !== null && (
        <>
          <StreamReachWarning showId={showId} streamId={takeoverStreamId} />
          <Suspense
            fallback={
              <TakeoverFrame>
                <TakeoverNote>No picture yet</TakeoverNote>
              </TakeoverFrame>
            }
          >
            <TakeoverPreview key={takeoverStreamId} streamId={takeoverStreamId} />
          </Suspense>
          {takeoverLive ? (
            <Button
              variant="destructive"
              loading={update.isPending}
              onClick={() => update.mutate({ takeoverLive: false })}
            >
              End takeover
            </Button>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <Button
                variant="outline"
                disabled={update.isPending}
                onClick={() => update.mutate({ takeoverStreamId: null })}
              >
                Disarm
              </Button>
              <Button loading={update.isPending} onClick={() => update.mutate({ takeoverLive: true })}>
                Take over
              </Button>
            </div>
          )}
        </>
      )}
      <FormError error={update.error} />
    </div>
  );
};

interface TakeoverSoundProps {
  showId: string;
  mix: NonNullable<OperatedShow['takeoverMix']>;
}

const TakeoverSound: FC<TakeoverSoundProps> = ({ showId, mix }) => {
  const organisationId = useOrganisationId();
  const update = useMixShowStream(organisationId, showId);
  return (
    <SoundControl
      label={mix.name}
      volumeDb={mix.volumeDb}
      muted={mix.muted}
      error={update.error}
      onSoundChange={change => update.mutate({ streamId: mix.streamId, ...change })}
    />
  );
};

interface NamedStream {
  code: string | null;
  name: string;
}

function optionLabel(stream: NamedStream): string {
  return stream.code ? `${stream.code} · ${stream.name}` : stream.name;
}

interface TakeoverStateProps {
  armed: boolean;
  live: boolean;
}

const TakeoverState: FC<TakeoverStateProps> = ({ armed, live }) => {
  if (live) {
    return (
      <Badge variant="destructive" title="It is on air in place of the grid, whose cameras are released.">
        On air
      </Badge>
    );
  }
  if (armed) {
    return (
      <Badge variant="outline" title="It is playing off air, ready to cut to.">
        Armed, not on air
      </Badge>
    );
  }
  return <span className="text-custom-12 text-muted-foreground">Nothing armed</span>;
};

interface TakeoverPreviewProps {
  streamId: string;
}

const TakeoverPreview: FC<TakeoverPreviewProps> = ({ streamId }) => {
  const organisationId = useOrganisationId();
  const readQuery = useSuspenseQuery(streamMoqReadQueryOptions(organisationId, streamId));
  const read = readQuery.data;
  if ('failure' in read) {
    return (
      <TakeoverFrame>
        <TakeoverNote>No preview: {read.failure}</TakeoverNote>
      </TakeoverFrame>
    );
  }
  return (
    <TakeoverFrame>
      <TakeoverNote>No picture yet</TakeoverNote>
      <MoqPlayer
        url={read.url}
        fallbacks={read.fallbacks}
        broadcast={read.broadcast}
        className="relative block size-full object-contain opacity-0 data-picture:opacity-100"
      />
    </TakeoverFrame>
  );
};

interface TakeoverFrameProps {
  children: ReactNode;
}

const TakeoverFrame: FC<TakeoverFrameProps> = ({ children }) => {
  return <div className="relative aspect-video w-full overflow-hidden rounded-md bg-black">{children}</div>;
};

interface TakeoverNoteProps {
  children: ReactNode;
}

const TakeoverNote: FC<TakeoverNoteProps> = ({ children }) => {
  return (
    <p className="absolute inset-0 flex items-center justify-center px-4 text-center text-custom-12 text-white/60">
      {children}
    </p>
  );
};
