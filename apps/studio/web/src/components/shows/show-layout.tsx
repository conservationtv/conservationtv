import type { ComponentProps, FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { WarningIcon } from '@phosphor-icons/react';
import { LAYOUTS, layoutOf, type ShowOrientation, type SlotRect } from '@conservationtv/shows';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@conservationtv/ui/components/select';
import { cn } from '@conservationtv/ui/lib/utils';

import { FormError } from '@/components/common/form-error';
import { LayoutCell, LayoutGrid, type LayoutCellProps } from '@/components/shows/layout-grid';
import { useLineupDrag, useLineupSlot, type LineupDrag } from '@/components/shows/lineup-drag';
import { unreachingOutputsOf } from '@/components/shows/unreachable';
import { useOrganisationId } from '@/hooks/use-organisation';
import { showQueryOptions, useUpdateShowControls, type LineupStream } from '@/queries/shows';

// A show's layout, as its controls operate it: how many slots it has, and what is in each. Both are drawn from the
// layout table in packages/shows, which the broadcast is composed from, for the show's orientation.

export interface ShowLayoutProps {
  showId: string;
}

/** Chooses the show's layout, from none to six slots, each drawn as it is laid out, under a "Layout" label. Any member. */
export const ShowLayoutPicker: FC<ShowLayoutProps> = ({ showId }) => {
  return (
    <div className="flex items-center justify-between gap-2">
      <span id={`${showId}-layout`} className="text-custom-13 text-muted-foreground">
        Layout
      </span>
      <ShowLayoutSelect showId={showId} />
    </div>
  );
};

/** The layout's dropdown alone, named to assistive technology, for where there's no room for a label. Any member. */
export const ShowLayoutSelect: FC<ShowLayoutProps> = ({ showId }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateShowControls(organisationId, showId);
  const layoutQuery = useSuspenseQuery({
    ...showQueryOptions(organisationId, showId),
    select: show => ({ slots: show.slots, orientation: show.orientation })
  });
  const { slots, orientation } = layoutQuery.data;
  return (
    <div className="flex flex-col items-end gap-1">
      <Select<number>
        value={slots}
        onValueChange={value => {
          if (value !== null && value !== slots) update.mutate({ slots: value });
        }}
      >
        <SelectTrigger size="sm" aria-label="Layout" className="border-transparent bg-transparent">
          <SelectValue>{(value: number) => layoutName(value)}</SelectValue>
        </SelectTrigger>
        <SelectContent align="end" alignItemWithTrigger={false} className="w-auto min-w-44 p-1">
          {LAYOUTS[orientation].map((rects, count) => (
            <SelectItem
              key={count}
              value={count}
              className="group/layout min-h-10 gap-3 py-1.5 pr-9 pl-1.5 text-custom-13 data-selected:font-medium"
            >
              <LayoutThumbnail orientation={orientation} rects={rects} />
              {layoutName(count)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <FormError error={update.error} />
    </div>
  );
};

interface LayoutThumbnailProps {
  orientation: ShowOrientation;
  /** The layout's positions, from the layout table. */
  rects: readonly SlotRect[];
}

/** A thumbnail's size: 48 wide when landscape, and as tall as that (27) when portrait, so every item is as tall. */
const THUMBNAIL_SIZES = { landscape: 'w-12', portrait: 'h-[27px] w-auto' } satisfies Record<ShowOrientation, string>;

/**
 * A layout drawn small, for choosing it: its positions as cells, tinted for the one chosen (under a `group/layout`
 * item); an empty frame, dashed, for none.
 */
const LayoutThumbnail: FC<LayoutThumbnailProps> = ({ orientation, rects }) => {
  const size = THUMBNAIL_SIZES[orientation];
  if (rects.length === 0) {
    return (
      <LayoutGrid
        aria-hidden
        orientation={orientation}
        className={cn(size, 'shrink-0 rounded-[3px] border border-dashed border-border')}
      />
    );
  }
  return (
    <LayoutGrid
      aria-hidden
      orientation={orientation}
      className={cn(size, 'shrink-0 gap-[2px] rounded-[3px] border border-border p-[2px]')}
    >
      {rects.map(rect => (
        <LayoutCell
          key={rect.join()}
          rect={rect}
          className="rounded-[1.5px] bg-muted group-data-selected/layout:bg-primary/25"
        />
      ))}
    </LayoutGrid>
  );
};

/** What a layout is called, by its slot count: "6 cam", or "No cameras" for none. */
function layoutName(slots: number): string {
  return slots === 0 ? 'No cameras' : `${String(slots)} cam`;
}

/**
 * The layout as it is on screen, each slot showing its stream's code (or name): drag one onto another to swap them, or
 * press one and then another (lineup-drag.ts). An empty slot is never dropped on. Swaps show at once. Under the
 * <ShowLineupDrag> it needs, a slot swaps with any other target under it too. On a phone the map fills the column, so a
 * finger is left to scroll the page rather than drag.
 */
export interface ShowLayoutMapProps extends ShowLayoutProps {
  /** What a slot says of its stream: its code, or its name, unless this says otherwise (its short code, say). */
  label?: (stream: LineupStream) => string;
}

export const ShowLayoutMap: FC<ShowLayoutMapProps> = ({ showId, label = codeOrName }) => {
  const organisationId = useOrganisationId();
  const showQuery = useSuspenseQuery(showQueryOptions(organisationId, showId));
  const lineupDrag = useLineupDrag();
  const show = showQuery.data;
  const { orientation, slots, lineup } = show;
  const rects = layoutOf(orientation, slots);
  // A portrait map takes the height its frame gives it (`MapFrame`), centred, in a light 9:16 border of its own, so it
  // reads as a tall canvas rather than loose cells.
  const size = orientation === 'portrait' ? 'h-full w-auto rounded-lg border border-border/70 p-1.5' : undefined;
  const at = (position: number) => lineup.find(stream => stream.position === position);

  if (rects.length === 0) {
    return (
      <MapFrame orientation={orientation}>
        <LayoutGrid
          orientation={orientation}
          className={cn(
            size,
            'place-items-center rounded-lg border border-dashed text-custom-13 text-muted-foreground'
          )}
        >
          <span className="col-span-full row-span-full text-center">No cameras on screen</span>
        </LayoutGrid>
      </MapFrame>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <MapFrame orientation={orientation}>
        <LayoutGrid
          orientation={orientation}
          className={cn(size, 'gap-1.5')}
          role="group"
          aria-label="What is on screen, by slot"
          aria-describedby={`${showId}-slots-help`}
        >
          {rects.map((rect, index) => {
            const stream = at(index + 1);
            return (
              <MapSlot
                key={rect.join()}
                lineupDrag={lineupDrag}
                rect={rect}
                position={index + 1}
                stream={stream}
                label={stream ? label(stream) : 'Empty'}
                unreaching={stream ? unreachingOutputsOf(show, stream.streamId).map(output => output.name) : []}
              />
            );
          })}
        </LayoutGrid>
      </MapFrame>
      <p id={`${showId}-slots-help`} className="sr-only" aria-live="polite">
        {lineupDrag.pickedStream
          ? `${lineupDrag.pickedStream.name} picked: choose another to swap it with, or press Escape.`
          : 'Drag a slot onto another to swap them, or press one and then another.'}
      </p>
      <FormError error={lineupDrag.swap.error} />
    </div>
  );
};

interface MapFrameProps extends ComponentProps<'div'> {
  orientation: ShowOrientation;
}

/**
 * Where the map goes, as wide as the column: 16:9 for a landscape map, which fills it, and a quarter taller than that
 * for a portrait one (64:45), centred in it, so a tall map stays close to a landscape one's height in a card.
 */
const MapFrame: FC<MapFrameProps> = ({ orientation, className, ...props }) => {
  return (
    <div
      data-orientation={orientation}
      className={cn(
        'flex w-full justify-center',
        orientation === 'portrait' ? 'aspect-[64/45]' : 'aspect-video',
        className
      )}
      {...props}
    />
  );
};

interface MapSlotProps extends LayoutCellProps {
  lineupDrag: LineupDrag;
  /** Its position in the lineup, from 1. */
  position: number;
  /** The stream in it, or none for an empty slot. */
  stream: LineupStream | undefined;
  /** What it says. */
  label: string;
  /** The outputs following the show that cannot reach its stream, by name: the lineup below says why. */
  unreaching: string[];
}

/**
 * One slot of the map: its stream's code (or name), or empty, marked when an output cannot reach it. A handle
 * (useLineupSlot), styled by its marks and `data-empty`.
 */
const MapSlot: FC<MapSlotProps> = ({ lineupDrag, position, stream, label, unreaching, className, ...props }) => {
  const handle = useLineupSlot(lineupDrag, stream);
  return (
    <LayoutCell
      role="button"
      tabIndex={0}
      aria-label={slotLabel(position, stream, unreaching)}
      data-empty={stream ? undefined : ''}
      className={cn(
        'flex min-w-0 cursor-grab items-center justify-center gap-1 overflow-hidden rounded-md bg-muted px-1 text-custom-13 font-semibold text-muted-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-ring',
        'data-empty:cursor-default data-empty:border data-empty:border-dashed data-empty:bg-transparent data-empty:font-normal',
        'lineup-handle data-picked:ring-2 data-picked:ring-primary data-dragging:cursor-grabbing',
        className
      )}
      {...props}
      {...handle}
    >
      {unreaching.length > 0 && <WarningIcon aria-hidden className="size-3.5 shrink-0 text-custom-warning" />}
      <span className="truncate">{label}</span>
    </LayoutCell>
  );
};

/** A stream as a slot says it by default: its code, or its name. */
function codeOrName(stream: LineupStream): string {
  return stream.code ?? stream.name;
}

/**
 * What a slot is, to assistive technology: its position, its stream or that it is empty, and the outputs that cannot
 * reach its stream, as the warning icon says it to the eye.
 */
function slotLabel(position: number, stream: LineupStream | undefined, unreaching: readonly string[]): string {
  const label = `Slot ${String(position)}: ${stream ? stream.name : 'empty'}`;
  return unreaching.length === 0 ? label : `${label}; ${unreaching.join(', ')} cannot reach it`;
}
