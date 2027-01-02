import { createContext, use, useEffect, useState, type ComponentProps, type FC, type ReactNode } from 'react';
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { SpeakerHighIcon, SpeakerSlashIcon } from '@phosphor-icons/react';
import { Stack, StackStage, useStack, type StackLayerState, type StackStream } from '@strangecyan/vignette/react';
import { poll, sse, websocket, type TransportStream } from '@strangecyan/vignette/transports';
import { Button } from '@conservationtv/ui/components/button';
import { cn } from '@conservationtv/ui/lib/utils';

import { MonitorSoundContext } from '@/components/shows/monitor-sound';
import { SOURCES } from '@/components/shows/show-sources';
import { SyncGroup } from '@/components/streams/sync-group';
import { useOrganisationId } from '@/hooks/use-organisation';
import { api } from '@/lib/api';
import { showOperationMutationKey, showQueryOptions, type ShowLayer } from '@/queries/shows';

// A show on screen (apps/studio/api/src/shows, docs/shows.md): its base, the grid, with the layers shown now stacked
// over it, bottom first, each a vignette stream of its own, as each output's agent stacks them in OBS. `ShowStack`
// follows and stacks them; the page places what it shows of them inside it: the stage, its sound, how far it is, and
// the read refresh.
//
// The base and the layers the API composes are followed from the show's object; a stream composed elsewhere at its
// own URL and by its own transport, with vignette's own sources alone, so it can play none of the organisation's exposures.

/** Nothing placed: no stream sources for a layer from elsewhere. */
const NO_SOURCES: StackStream['sources'] = [];

/** Whether someone watching asked to hear the show, and how to ask or stop: the stage is a monitor. */
interface MonitorListening {
  listening: boolean;
  setListening: (listening: boolean) => void;
}

const MonitorListeningContext = createContext<MonitorListening | null>(null);

function useMonitorListening(): MonitorListening {
  const listening = use(MonitorListeningContext);
  if (listening === null) throw new Error('A show’s stage parts are placed inside its <ShowStack>');
  return listening;
}

export interface ShowStackProps {
  showId: string;
  children: ReactNode;
}

/**
 * A show's base and its layers shown now, followed and stacked by vignette's React target, for the parts placed inside
 * it. The API's are followed by WebSocket at the addresses the SDK gives; every
 * connection is sent setup and the latest update first (a show never composed is composed for it), so each stream
 * simply redials with backoff when it drops. The session cookie travels with the upgrade, as with every call to the
 * API. A layer turned on, off or moved changes the stack, not its streams: each is keyed by its layer, the base by the
 * show. Key it by the show where it is used: another show is other streams, so it starts over.
 *
 * It is a monitor: silent until someone watching asks to hear it (`StageSound`). Around the stack rather than inside
 * it: sources placed for their sound alone, and sources placed in more than one scene, render in hosts of each
 * `<Stream>`'s own beside its children, and must read it too. So must the sync group, which has every camera on the
 * stage show the same moment of capture.
 */
export const ShowStack: FC<ShowStackProps> = ({ showId, children }) => {
  const organisationId = useOrganisationId();
  const layersQuery = useSuspenseQuery({ ...showQueryOptions(organisationId, showId), select: show => show.layers });
  const streams = shownStreams(organisationId, showId, layersQuery.data);
  const [listening, setListening] = useState(false);
  return (
    <MonitorListeningContext value={{ listening, setListening }}>
      <MonitorSoundContext value={listening}>
        <SyncGroup>
          <Stack streams={streams} sources={SOURCES}>
            {children}
          </Stack>
        </SyncGroup>
      </MonitorSoundContext>
    </MonitorListeningContext>
  );
};

const TRANSPORTS = { sse, websocket, poll } satisfies Record<
  NonNullable<ShowLayer['transport']>,
  (url: string) => TransportStream
>;

/** The streams made so far, by transport and address. */
const STREAMS = new Map<string, TransportStream>();

/**
 * The stream at `url`, the same one each time it is asked for: vignette follows a layer afresh when it is given another
 * stream, and the layers are read again every half minute. A stream holds no connection of its own until it is followed.
 */
function streamAt(transport: keyof typeof TRANSPORTS, url: string): TransportStream {
  const key = `${transport} ${url}`;
  const known = STREAMS.get(key);
  if (known !== undefined) return known;
  const stream = TRANSPORTS[transport](url);
  STREAMS.set(key, stream);
  return stream;
}

/** The base, by the address the SDK gives, then the layers shown, bottom first: the API's likewise, others' at theirs. */
function shownStreams(organisationId: string, showId: string, layers: readonly ShowLayer[]): StackStream[] {
  const follow = api.organisations.shows.follow({ id: organisationId, showId });
  const base: StackStream = { id: showId, stream: streamAt('websocket', follow) };
  const shown = layers
    .filter(layer => layer.enabled)
    .map((layer): StackStream => {
      if (layer.url !== null && layer.transport !== null) {
        return { id: layer.id, stream: streamAt(layer.transport, layer.url), sources: NO_SOURCES };
      }
      const url = api.organisations.shows.layers.follow({ id: organisationId, showId, layerId: layer.id });
      return { id: layer.id, stream: streamAt('websocket', url) };
    });
  return [base, ...shown];
}

/** The stacked picture. Isolated, so the layers' own stacking stays inside it, under anything placed over it. */
export const ShowStackStage: FC<ComponentProps<typeof StackStage>> = ({ className, ...props }) => {
  return <StackStage className={cn('isolate w-full overflow-hidden rounded-lg bg-black', className)} {...props} />;
};

/**
 * While anything placed in the base or a layer has sound: asks to hear the show, or stops hearing it. Once asked, a
 * browser may still hold the sound back until the page is pressed (vignette reports it `blocked`), so it asks again
 * then: pressing it is the gesture vignette's mixers wait for, and resumes them.
 */
export const StageSound: FC<ComponentProps<typeof Button>> = ({ className, ...props }) => {
  const { listening, setListening } = useMonitorListening();
  const stacked = useStack();
  const audible = stacked.some(layer => layer.snapshot?.sources.some(source => source.audio !== undefined) ?? false);
  if (!audible) return null;
  const blocked = stacked.some(layer => layer.status.audio?.state === 'blocked');
  const playing = listening && !blocked;
  return (
    <Button
      variant="secondary"
      size="sm"
      className={cn('opacity-90 shadow-sm', className)}
      aria-pressed={playing}
      onClick={() => setListening(!playing)}
      {...props}
    >
      {playing ? <SpeakerHighIcon /> : <SpeakerSlashIcon />}
      {playing ? 'Sound on' : 'Enable sound'}
    </Button>
  );
};

export interface StageStatusProps extends ComponentProps<'p'> {
  showId: string;
}

/** Where the stage is with its streams: the first that can’t be shown and why, else the first still catching up. */
export const StageStatus: FC<StageStatusProps> = ({ showId, className, ...props }) => {
  const organisationId = useOrganisationId();
  const layersQuery = useSuspenseQuery({ ...showQueryOptions(organisationId, showId), select: show => show.layers });
  const stacked = useStack();
  const named = (layer: StackLayerState) => {
    if (layer.id === showId) return 'The grid';
    return layersQuery.data.find(each => each.id === layer.id)?.name ?? 'A layer';
  };
  const failed = stacked.find(layer => layer.status.error !== undefined);
  const behind = stacked.find(layer => layer.status.phase !== 'settled');
  let text = 'settled';
  if (failed) text = `Can’t show ${named(failed)}: ${failed.status.error?.message ?? ''}`;
  else if (behind) text = `${named(behind)}: ${behind.status.phase}`;
  return (
    <p className={cn('text-custom-12 text-muted-foreground tabular-nums', className)} {...props}>
      {text}
    </p>
  );
};

export interface ShowReadRefreshProps {
  showId: string;
}

/**
 * Reads the show's controls again whenever its base or any of its layers is composed again, which is how anything
 * that changed it elsewhere (chat, a camera locked, another member) reaches them; left alone while an operation from
 * here is in flight, which reads them again itself once it settles. Renders nothing.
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
