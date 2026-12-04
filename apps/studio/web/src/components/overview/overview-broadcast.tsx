import { Suspense, type FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { CaretDownIcon, DevicesIcon, GearIcon, JoystickIcon, LockIcon, VideoCameraIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';
import { Button } from '@conservationtv/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@conservationtv/ui/components/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@conservationtv/ui/components/popover';
import { Skeleton } from '@conservationtv/ui/components/skeleton';
import { cn } from '@conservationtv/ui/lib/utils';

import { FormError } from '@/components/common/form-error';
import { useLineupDrag, useLineupSource, type LineupDrag } from '@/components/shows/lineup-drag';
import { ShowLayoutMap, ShowLayoutSelect } from '@/components/shows/show-layout';
import { ShowLineupDrag } from '@/components/shows/show-lineup-drag';
import type { SignalBroadcastPartProps } from '@/components/signal/signal-broadcast-layer';
import { shortCodeOf } from '@/components/streams/short-code';
import { useOrganisationId } from '@/hooks/use-organisation';
import { showQueryOptions, type LineupStream } from '@/queries/shows';

// What the overview puts in a broadcast's card on the signal map (SignalBroadcastLayer): its show and its own page,
// as icons in its header; and, for one the studio drives, its show's layout (chosen here) as it's on screen, each
// stream by its short code, with the rest of the show's lineup in a popover under it. A stream's code there drags onto
// a slot to swap them, as the slots do with each other (lineup-drag.ts). An output driven from outside the studio has no show to draw.
//
// Each show is read on its own, as its page reads it: one request a show, every half minute.

/** The broadcast's show (for one the studio drives) and its output's page, as icons. */
export const OverviewBroadcastActions: FC<SignalBroadcastPartProps> = ({ broadcast }) => {
  return (
    <div className="-my-1 -mr-1.5 flex shrink-0 items-center">
      {broadcast.showId && (
        <Button
          variant="ghost"
          size="icon"
          className="[&_svg]:size-[18px]"
          nativeButton={false}
          aria-label="Show"
          render={<Link to={`shows/${broadcast.showId}`} />}
        >
          <JoystickIcon />
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon"
        className="[&_svg]:size-[18px]"
        nativeButton={false}
        aria-label="Output"
        render={<Link to={`outputs/${broadcast.id}`} />}
      >
        <GearIcon />
      </Button>
    </div>
  );
};

/**
 * The broadcast's show's layout and the rest of its lineup, for one the studio drives (nothing otherwise): its slots,
 * under the layout's dropdown, then the rest of the lineup.
 */
export const OverviewBroadcastShow: FC<SignalBroadcastPartProps> = ({ broadcast }) => {
  if (!broadcast.showId) return null;
  return (
    // Its own boundary: a broadcast that picks up a show on the topology's poll holds its card's place while the show
    // loads, rather than the whole map's.
    <Suspense fallback={<Skeleton className="aspect-video w-full rounded-md" />}>
      <ShowLineupDrag showId={broadcast.showId}>
        <div className="flex flex-col gap-2 whitespace-normal">
          <div className="-my-1 flex justify-end">
            <ShowLayoutSelect showId={broadcast.showId} />
          </div>
          <ShowLayoutMap showId={broadcast.showId} label={shortCodeOf} />
          <OtherSources showId={broadcast.showId} />
        </div>
      </ShowLineupDrag>
    </Suspense>
  );
};

interface OtherSourcesProps {
  showId: string;
}

/**
 * The show's lineup that isn't on screen, in a popover: the streams waiting after the layout's slots, and the cameras
 * that are locked, skipped where they stand. Always there, so it says so when all of it is on screen.
 */
const OtherSources: FC<OtherSourcesProps> = ({ showId }) => {
  const organisationId = useOrganisationId();
  const showQuery = useSuspenseQuery(showQueryOptions(organisationId, showId));
  const lineupDrag = useLineupDrag(showId);
  const { slots, lineup } = showQuery.data;
  const onScreen = lineup.filter(stream => stream.position !== null && stream.position <= slots);
  const others = lineup.filter(stream => stream.position === null || stream.position > slots);
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="group/other flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-1 text-custom-13 text-foreground outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        <span className="flex items-center gap-1 text-muted-foreground [&_svg]:size-4">
          <VideoCameraIcon />
          <DevicesIcon />
        </span>
        <span className="truncate">Other sources</span>
        <CaretDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform group-data-popup-open/other:rotate-180" />
      </PopoverTrigger>
      <PopoverContent className="w-[min(42rem,calc(100vw-2rem))] gap-2 p-3">
        {others.length === 0 ? (
          <p className="text-custom-13 text-muted-foreground">
            Everything in the lineup is on screen. Choose a layout with fewer slots to take some off, or add a stream on
            the show’s page.
          </p>
        ) : (
          <>
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3" aria-label="Other sources">
              {others.map(stream => (
                <li key={stream.streamId}>
                  <OtherSource lineupDrag={lineupDrag} stream={stream} onScreen={onScreen} />
                </li>
              ))}
            </ul>
            <p className="text-custom-12 text-muted-foreground">
              Drag one onto a slot to put it on screen there, or choose the slot it takes.
            </p>
          </>
        )}
        <FormError error={lineupDrag.swap.error} />
      </PopoverContent>
    </Popover>
  );
};

interface OtherSourceProps {
  lineupDrag: LineupDrag;
  stream: LineupStream;
  /** The streams on screen, any of which this one may take the place of. */
  onScreen: LineupStream[];
}

/**
 * One of the lineup off screen: its code (or its name's first letters), which drags onto a slot to swap them but is
 * never dropped on itself; and what it's to take the place of, chosen from what's on screen. A locked camera is
 * greyed and can't be moved until it's unlocked.
 */
const OtherSource: FC<OtherSourceProps> = ({ lineupDrag, stream, onScreen }) => {
  const locked = stream.position === null;
  return (
    <div className={cn('flex h-9 items-stretch rounded-md border border-border bg-card', locked && 'opacity-60')}>
      {locked ? (
        <span className="flex min-w-12 shrink-0 items-center justify-center rounded-l-[5px] bg-muted px-2 text-muted-foreground">
          <LockIcon aria-label="Locked, skipped" className="size-3.5" />
        </span>
      ) : (
        <SourceHandle lineupDrag={lineupDrag} stream={stream} />
      )}
      {locked ? (
        <span className="flex min-w-0 flex-1 items-center px-3 text-custom-13" aria-disabled>
          <span className="truncate">{stream.name}</span>
        </span>
      ) : (
        <NativeSelect
          className="min-w-0 flex-1 [&_select]:h-full [&_select]:rounded-none [&_select]:border-0 [&_select]:bg-transparent [&_select]:pl-3 [&_select]:text-custom-13"
          aria-label={`The slot ${stream.name} takes`}
          value={stream.streamId}
          onChange={event => {
            if (event.target.value !== stream.streamId) {
              lineupDrag.swap.mutate({ a: stream.streamId, b: event.target.value });
            }
          }}
        >
          <NativeSelectOption value={stream.streamId}>{stream.name}</NativeSelectOption>
          {onScreen.map(option => (
            <NativeSelectOption key={option.streamId} value={option.streamId}>
              {`In place of ${option.code ? `${option.code} · ${option.name}` : option.name}`}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      )}
    </div>
  );
};

interface SourceHandleProps {
  lineupDrag: LineupDrag;
  stream: LineupStream;
}

/** The coloured end of a source's row: what's dragged, or pressed and then a slot (useLineupSource). */
const SourceHandle: FC<SourceHandleProps> = ({ lineupDrag, stream }) => {
  const handle = useLineupSource(lineupDrag, stream);
  return (
    <span
      {...handle}
      role="button"
      tabIndex={0}
      aria-label={`${stream.name}: drag onto a slot to put it on screen, or press it and then a slot`}
      className={cn(
        'flex min-w-12 shrink-0 cursor-grab items-center justify-center rounded-l-[5px] bg-muted px-2 font-mono text-custom-12 font-semibold text-muted-foreground tabular-nums outline-none select-none',
        'focus-visible:ring-2 focus-visible:ring-ring',
        'data-picked:ring-2 data-picked:ring-primary',
        'data-dragging:relative data-dragging:z-10 data-dragging:cursor-grabbing data-dragging:rounded-md data-dragging:shadow-lg data-dragging:ring-1 data-dragging:ring-border'
      )}
    >
      {shortCodeOf(stream)}
    </span>
  );
};
