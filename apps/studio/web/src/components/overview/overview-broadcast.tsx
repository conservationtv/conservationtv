import { Suspense, useEffect, useRef, useState, type FC, type RefObject } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { CaretDownIcon, DevicesIcon, GearIcon, JoystickIcon, LockIcon, VideoCameraIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';
import { Button } from '@conservationtv/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@conservationtv/ui/components/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@conservationtv/ui/components/popover';
import { Skeleton } from '@conservationtv/ui/components/skeleton';
import { cn } from '@conservationtv/ui/lib/utils';

import { FormError } from '@/components/common/form-error';
import { useLineupDrag, useLineupSource, useLineupTarget, type LineupDrag } from '@/components/shows/lineup-drag';
import { ShowLayoutMap, ShowLayoutSelect } from '@/components/shows/show-layout';
import { LineupPicked, ShowLineupDrag } from '@/components/shows/show-lineup-drag';
import type { SignalBroadcastPartProps } from '@/components/signal/signal-broadcast-layer';
import { shortCodeOf } from '@/components/streams/short-code';
import { useOrganisationId } from '@/hooks/use-organisation';
import { showQueryOptions, type LineupStream } from '@/queries/shows';

// What the overview puts in a broadcast's card on the signal map (SignalBroadcastLayer): its show and its own page,
// as icons in its header; and, for one the studio drives, its show's layout (chosen here) as it's on screen, each
// stream by its short code, with the rest of the show's lineup in a popover under it. A stream's code there drags onto
// a slot to swap them, as the slots do with each other, and a slot held opens the popover to be dropped in it
// (lineup-drag.ts). An output driven from outside the studio has no show to draw.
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
        <OverviewShowControls showId={broadcast.showId} />
      </ShowLineupDrag>
    </Suspense>
  );
};

interface OverviewShowControlsProps {
  showId: string;
}

/** The layout's dropdown, its slots, and the rest of the lineup under them, which opens beside the whole. */
const OverviewShowControls: FC<OverviewShowControlsProps> = ({ showId }) => {
  const area = useRef<HTMLDivElement>(null);
  return (
    <div ref={area} className="flex flex-col gap-2 whitespace-normal">
      <div className="-my-1 flex justify-end">
        <ShowLayoutSelect showId={showId} />
      </div>
      <ShowLayoutMap showId={showId} label={shortCodeOf} />
      <OtherSources showId={showId} area={area} />
    </div>
  );
};

interface OtherSourcesProps {
  showId: string;
  /**
   * The show's controls, the list's trigger at their foot: the list opens below them, or above them where there's no
   * room below, so it never covers the slots a held one is dropped on.
   */
  area: RefObject<HTMLDivElement | null>;
}

/**
 * The show's lineup that isn't on screen, in a popover the width of the card: the streams waiting after the layout's
 * slots, and the cameras that are locked, skipped where they stand. Always there, so it says so when all of it is on
 * screen. A slot held (picked by a press, or dragged for a moment) opens it too, while there's anything to swap it
 * with: dropped on one of the rest it swaps with it, and dropped on the space at the top it goes off screen, the next
 * waiting stream coming on in its place. It closes again once the slot is let go, unless it was open already, and keeps what it said
 * while the slot was held until it has closed (or settled, if it stays open), so it never changes as it goes.
 */
const OtherSources: FC<OtherSourcesProps> = ({ showId, area }) => {
  const organisationId = useOrganisationId();
  const showQuery = useSuspenseQuery(showQueryOptions(organisationId, showId));
  const lineupDrag = useLineupDrag();
  const [open, setOpen] = useState(false);
  const { slots, lineup } = showQuery.data;
  const onScreen = lineup.filter(stream => stream.position !== null && stream.position <= slots);
  const others = lineup.filter(stream => stream.position === null || stream.position > slots);
  const next = others.find(stream => stream.position !== null);
  const slotHeld = next !== undefined && holdingSlot(lineupDrag);
  const { held, live, onClosed } = useHeldSlot(lineupDrag, next, slotHeld, open);
  const openedByHold = useOpenedByHold(live, slotHeld);
  return (
    <Popover
      open={open || openedByHold}
      onOpenChange={(opening, details) => {
        // A press on a slot is part of swapping, and leaves the list open.
        if (!opening && pressedSlot(details.event)) return;
        setOpen(opening);
      }}
      onOpenChangeComplete={opened => {
        if (!opened) onClosed();
      }}
    >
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
        {others.length > 0 && (
          <span className="rounded-full bg-muted px-1.5 text-custom-12 text-muted-foreground tabular-nums">
            {others.length}
          </span>
        )}
        <CaretDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform group-data-popup-open/other:rotate-180" />
      </PopoverTrigger>
      {/* Opened by a held slot, it leaves focus on the slot, so Escape still lets go of it. */}
      {/* It grows out of a strip as tall as the trigger (h-8) at the edge it opens from, not out of the whole area. */}
      <PopoverContent
        anchor={area}
        align="start"
        initialFocus={open}
        finalFocus={open}
        className="w-(--anchor-width) max-w-[calc(100vw-2rem)] gap-1.5 p-1.5 [--morph-across-y:calc(2rem_+_var(--morph-gap,0px))] [--morph-h:calc(100%_-_2rem)]"
      >
        <LineupPicked className="justify-between shadow-none" />
        {held && <OffScreen lineupDrag={lineupDrag} next={held.next} />}
        {others.length === 0 ? (
          <p className="p-1.5 text-custom-13 text-muted-foreground">
            Everything in the lineup is on screen. Choose a layout with fewer slots to take some off, or add a stream on
            the show’s page.
          </p>
        ) : (
          <>
            <ul className="flex flex-col gap-1" aria-label="Other sources">
              {others.map(stream => (
                <OtherSource key={stream.streamId} lineupDrag={lineupDrag} stream={stream} onScreen={onScreen} />
              ))}
            </ul>
            <p className="px-1.5 pb-0.5 text-custom-12 text-muted-foreground">{sourcesHelp(held)}</p>
          </>
        )}
        <FormError error={lineupDrag.swap.error} />
      </PopoverContent>
    </Popover>
  );
};

/** What the list says while a slot is held: how it's held, and what would come on in its place. */
interface HeldSlot {
  /** Whether it's dragged, rather than picked by a press. */
  moving: boolean;
  next: LineupStream;
}

/** What the list's last line says: how to swap with one of it, as a slot is held or not. */
function sourcesHelp(held: HeldSlot | null): string {
  if (!held) return 'Drag one onto a slot to put it on screen there, or choose the slot it takes.';
  return held.moving ? 'Drop it on one to swap them.' : 'Choose one to swap them.';
}

/** What the list says of a held slot (`held`), the slot held now (`live`), and what to call once it has closed. */
interface HeldSlotView {
  held: HeldSlot | null;
  live: HeldSlot | null;
  onClosed: () => void;
}

/**
 * What the list says while a slot is held, kept once it's let go: the swap it makes changes `next` at once, and the
 * list shouldn't change under the slot as it settles, or as the list closes. Left open (it was open before), it says
 * what it does when nothing's held as soon as the slot has settled.
 */
function useHeldSlot(
  lineupDrag: LineupDrag,
  next: LineupStream | undefined,
  slotHeld: boolean,
  open: boolean
): HeldSlotView {
  const [kept, setKept] = useState<HeldSlot | null>(null);
  const live = liveHeldSlot(lineupDrag, next);
  if (live && !sameHeldSlot(kept, live)) setKept(live);
  if (!slotHeld && open && kept) setKept(null);
  const lingering = slotHeld || !open ? kept : null;
  return { held: live ?? lingering, live, onClosed: () => setKept(null) };
}

/**
 * How long a slot is dragged before the list opens for it: a quick swap between two slots never opens it over what's
 * below the card, only a drag that lingers (as one heading for the list does).
 */
const OPEN_AFTER_MS = 200;

/**
 * Whether a held slot opens the list: at once when it's picked by a press, and once it's been dragged a moment; once
 * open, it stays open until the slot has settled.
 */
function useOpenedByHold(live: HeldSlot | null, slotHeld: boolean): boolean {
  const [lingered, setLingered] = useState(false);
  const dragging = live?.moving === true;
  useEffect(() => {
    if (!dragging) return;
    const timer = window.setTimeout(() => setLingered(true), OPEN_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [dragging]);
  if (!slotHeld && lingered) setLingered(false);
  return slotHeld && (lingered || (live !== null && !live.moving));
}

/** What the list says of a slot held now (not one let go and settling), if one is. */
function liveHeldSlot({ held, drag }: LineupDrag, next: LineupStream | undefined): HeldSlot | null {
  if (next === undefined || held === null || held.source) return null;
  return { moving: drag?.moving === true, next };
}

function sameHeldSlot(a: HeldSlot | null, b: HeldSlot): boolean {
  return a !== null && a.moving === b.moving && a.next.streamId === b.next.streamId;
}

/** Whether a slot is held, or was just let go and is settling (perhaps in the list), which keeps the list open. */
function holdingSlot({ held, drag }: LineupDrag): boolean {
  if (held) return !held.source;
  return drag?.settling != null && !drag.source;
}

/** Whether what closed the list was a press on (or focus moving to) a slot. */
function pressedSlot(event: Event): boolean {
  const targets = [event.target, event instanceof FocusEvent ? event.relatedTarget : null];
  return targets.some(target => target instanceof Element && target.closest('[data-drop-kind="slot"]') !== null);
}

interface OffScreenProps {
  lineupDrag: LineupDrag;
  /** The first stream waiting off screen, which comes on in the held slot's place. */
  next: LineupStream;
}

/**
 * Where a held slot is dropped (or, picked by a press, pressed) to take it off screen: it swaps with the next stream
 * waiting, which comes on in its place (as it was while the slot was held, so it says the same once let go).
 */
const OffScreen: FC<OffScreenProps> = ({ lineupDrag, next }) => {
  const target = useLineupTarget(lineupDrag, next, 'source', 'off-screen');
  return (
    <button
      type="button"
      {...target}
      className={cn(
        'lineup-zone flex h-12 shrink-0 flex-col items-center justify-center rounded-md border border-dashed border-border text-custom-13 text-muted-foreground outline-none',
        'focus-visible:ring-2 focus-visible:ring-ring data-target:border-solid data-target:border-primary data-target:bg-muted data-target:text-foreground'
      )}
    >
      <span className="font-medium">Take off screen</span>
      <span className="text-custom-12">{`${shortCodeOf(next)} comes on in its place`}</span>
    </button>
  );
};

interface OtherSourceProps {
  lineupDrag: LineupDrag;
  stream: LineupStream;
  /** The streams on screen, any of which this one may take the place of. */
  onScreen: LineupStream[];
}

/**
 * One of the lineup off screen, and a target a held slot swaps with: its code (or its name's first letters), which
 * drags onto a slot to swap them but is never dropped on itself; and what it's to take the place of, chosen from
 * what's on screen. A locked camera is greyed and can't be moved, or swapped with, until it's unlocked.
 */
const OtherSource: FC<OtherSourceProps> = ({ lineupDrag, stream, onScreen }) => {
  const locked = stream.position === null;
  const target = useLineupTarget(lineupDrag, locked ? undefined : stream, 'source');
  return (
    <li
      {...target}
      className={cn('flex h-9 items-stretch rounded-md border border-border bg-card', locked && 'opacity-60')}
    >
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
    </li>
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
        'lineup-handle data-picked:ring-2 data-picked:ring-primary data-dragging:cursor-grabbing'
      )}
    >
      {shortCodeOf(stream)}
    </span>
  );
};
