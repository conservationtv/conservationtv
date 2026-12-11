import { useEffect, useState, type FC } from 'react';
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { MonitorIcon, SpeakerHighIcon, SpeakerSlashIcon } from '@phosphor-icons/react';
import { Stack, StackStage, useStack, type StackLayerState, type StackStream } from '@strangecyan/vignette/react';
import { Button } from '@conservationtv/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';

import { MonitorSoundContext } from '@/components/shows/monitor-sound';
import { SOURCES } from '@/components/shows/show-sources';
import { SyncGroup } from '@/components/streams/sync-group';
import { useOrganisationId } from '@/hooks/use-organisation';
import { api } from '@/lib/api';
import { showOperationMutationKey, showQueryOptions, type ShowLayer } from '@/queries/shows';

// A show on screen (apps/studio/api/src/shows, docs/shows.md): its layers shown now, bottom first, each a vignette
// stream of its own, stacked here as each output's agent stacks them in OBS. The layers the API composes are followed
// from the show's object; a stream composed elsewhere at its own URL, with vignette's own sources alone, so it can
// play none of the organisation's exposures.

export interface ShowStageProps {
  showId: string;
}

/** Nothing placed: no stream sources for a layer from elsewhere. */
const NO_SOURCES: StackStream['sources'] = [];

/**
 * A show's layers shown now, followed and stacked by vignette's React target. The API's layers are followed at the
 * WebSocket address the SDK gives, which `<Stream>` follows by its scheme; every connection is sent setup and the
 * latest update first (a show never composed is composed for it), so each stream simply redials with backoff when it
 * drops. The session cookie travels with the upgrade, as with every call to the API. A layer turned on, off or moved
 * changes the stack, not its streams: each is keyed by its layer. Keyed by the show where it is used: another show is
 * other streams, so it starts over.
 *
 * The stage is a monitor: it is silent until someone watching asks to hear it (`MonitorSoundContext`).
 */
export const ShowStage: FC<ShowStageProps> = ({ showId }) => {
  const organisationId = useOrganisationId();
  const layersQuery = useSuspenseQuery({ ...showQueryOptions(organisationId, showId), select: show => show.layers });
  const layers = layersQuery.data;
  const streams = shownStreams(organisationId, showId, layers);
  const [listening, setListening] = useState(false);
  if (streams.length === 0) return <NothingShown />;
  // Around the stack rather than inside it: sources placed for their sound alone, and sources placed in more than one
  // scene, render in hosts of each `<Stream>`'s own beside its children, and must read it too. So must the sync group,
  // which has every camera on the stage show the same moment of capture.
  return (
    <MonitorSoundContext value={listening}>
      <SyncGroup>
        <Stack streams={streams} sources={SOURCES}>
          <div className="flex flex-col gap-2">
            <div className="relative">
              {/* Isolated, so the layers' own stacking stays inside it, under the sound button. */}
              <StackStage className="isolate w-full overflow-hidden rounded-lg bg-black" />
              <StageSound listening={listening} onListeningChange={setListening} />
            </div>
            <StageStatus layers={layers} />
          </div>
          <ShowReadRefresh showId={showId} />
        </Stack>
      </SyncGroup>
    </MonitorSoundContext>
  );
};

/** The streams of the layers shown, bottom first: the API's by the address the SDK gives, others' at their own. */
function shownStreams(organisationId: string, showId: string, layers: readonly ShowLayer[]): StackStream[] {
  return layers
    .filter(layer => layer.enabled)
    .map(layer => {
      if (layer.kind === 'vignette') return { id: layer.id, url: layer.url ?? undefined, sources: NO_SOURCES };
      return {
        id: layer.id,
        url: api.organisations.shows.layers.follow({ id: organisationId, showId, layerId: layer.id })
      };
    });
}

/** In place of the stage while no layer is shown: every one turned off, or none at all. */
const NothingShown: FC = () => {
  return (
    <Empty className="aspect-video border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MonitorIcon />
        </EmptyMedia>
        <EmptyTitle>Nothing is shown</EmptyTitle>
        <EmptyDescription>Turn on one of the show’s layers, or add one, to put it on screen.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
};

interface StageStatusProps {
  layers: readonly ShowLayer[];
}

/** Where the stage is with its streams: the first layer that can’t be shown and why, else the first still catching up. */
const StageStatus: FC<StageStatusProps> = ({ layers }) => {
  const stacked = useStack();
  const named = (layer: StackLayerState) => layers.find(each => each.id === layer.id)?.name ?? 'A layer';
  const failed = stacked.find(layer => layer.status.error !== undefined);
  const behind = stacked.find(layer => layer.status.phase !== 'settled');
  let text = 'settled';
  if (failed) text = `Can’t show ${named(failed)}: ${failed.status.error?.message ?? ''}`;
  else if (behind) text = `${named(behind)}: ${behind.status.phase}`;
  return <p className="text-custom-12 text-muted-foreground tabular-nums">{text}</p>;
};

export interface StageSoundProps {
  listening: boolean;
  onListeningChange: (listening: boolean) => void;
}

/**
 * Over the stage's corner, while anything placed in any layer has sound: asks to hear the show, or stops hearing it.
 * Once asked, a browser may still hold the sound back until the page is pressed (vignette reports it `blocked`), so it
 * asks again then: pressing it is the gesture vignette's mixers wait for, and resumes them.
 */
export const StageSound: FC<StageSoundProps> = ({ listening, onListeningChange }) => {
  const stacked = useStack();
  const audible = stacked.some(layer => layer.snapshot?.sources.some(source => source.audio !== undefined) ?? false);
  if (!audible) return null;
  const blocked = stacked.some(layer => layer.status.audio?.state === 'blocked');
  const playing = listening && !blocked;
  return (
    <Button
      variant="secondary"
      size="sm"
      className="absolute right-2 bottom-2 opacity-90 shadow-sm"
      aria-pressed={playing}
      onClick={() => onListeningChange(!playing)}
    >
      {playing ? <SpeakerHighIcon /> : <SpeakerSlashIcon />}
      {playing ? 'Sound on' : 'Enable sound'}
    </Button>
  );
};

export interface ShowReadRefreshProps {
  showId: string;
}

/**
 * Reads the show's controls again whenever any of its layers is composed again, which is how anything that changed it
 * elsewhere (chat, a camera locked, another member) reaches them; left alone while an operation from here is in
 * flight, which reads them again itself once it settles. Renders nothing.
 */
export const ShowReadRefresh: FC<ShowReadRefreshProps> = ({ showId }) => {
  const organisationId = useOrganisationId();
  const client = useQueryClient();
  const stacked = useStack();
  const settled = stacked
    .filter(layer => layer.status.revision.settled !== undefined)
    .map(layer => `${layer.id}@${String(layer.status.revision.settled)}`)
    .join(' ');
  useEffect(() => {
    if (settled === '') return;
    if (client.isMutating({ mutationKey: showOperationMutationKey(organisationId, showId) }) > 0) return;
    void client.invalidateQueries({ queryKey: showQueryOptions(organisationId, showId).queryKey });
  }, [client, organisationId, showId, settled]);
  return null;
};
