import { useEffect, type FC, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { XIcon } from '@phosphor-icons/react';
import { cn } from '@conservationtv/ui/lib/utils';

import { LineupDragContext, useLineupDrag, useLineupDragState, type Drag } from '@/components/shows/lineup-drag';
import { shortCodeOf } from '@/components/streams/short-code';

import './lineup-drag.css';

export interface ShowLineupDragProps {
  showId: string;
  children: ReactNode;
}

/**
 * Shares one show's swapping between every handle and target under it (lineup-drag.ts), so a stream dragged from one
 * part drops on another, and draws the ghost a drag carries. A stream picked by a press is let go by Escape, or by a
 * press anywhere that isn't part of swapping (a handle, a target, or a popover they're in). Suspends until the show has
 * loaded.
 */
export const ShowLineupDrag: FC<ShowLineupDragProps> = ({ showId, children }) => {
  const value = useLineupDragState(showId);
  const { picked, setPicked } = value;
  useEffect(() => {
    if (!picked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPicked(null);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('[data-drop], .lineup-handle, [data-slot="popover-content"]')) return;
      setPicked(null);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [picked, setPicked]);
  return (
    <LineupDragContext value={value}>
      {children}
      {value.drag?.moving && <LineupDragGhost drag={value.drag} ghost={value.ghost} />}
    </LineupDragContext>
  );
};

interface LineupDragGhostProps {
  drag: Drag;
  /** Where the drag moves it with the pointer, between renders. */
  ghost: RefObject<HTMLDivElement | null>;
}

/**
 * What a drag carries: a copy of the handle picked up, over everything (popovers included), lifted and following the
 * pointer; once let go, it settles onto the target it was dropped on, or back where it came from. It stays where it was
 * picked up and is moved by `translate` (by the drag itself, as the pointer moves), so following never lays out.
 */
const LineupDragGhost: FC<LineupDragGhostProps> = ({ drag, ghost }) => {
  const { box, settling } = drag;
  const dx = settling ? settling.left - box.left : drag.dx;
  const dy = settling ? settling.top - box.top : drag.dy;
  const size = settling ?? box;
  return createPortal(
    <div
      ref={ghost}
      aria-hidden
      data-settling={settling ? '' : undefined}
      className={cn(drag.className, 'lineup-ghost rounded-md')}
      style={{
        left: box.left,
        top: box.top,
        width: size.width,
        height: size.height,
        translate: `${String(dx)}px ${String(dy)}px`
      }}
    >
      {drag.label}
    </div>,
    document.body
  );
};

export interface LineupPickedProps {
  className?: string;
}

/**
 * What's picked by a press, while it waits for what it swaps with: a pill saying so, with a way to let it go. Placed
 * by the page (over the bottom of the map, or atop the list of the rest); nothing while nothing's picked.
 */
export const LineupPicked: FC<LineupPickedProps> = ({ className }) => {
  const { pickedStream, setPicked } = useLineupDrag();
  if (!pickedStream) return null;
  return (
    <div
      className={cn(
        'lineup-picked flex h-7 items-center gap-1.5 rounded-full border border-border bg-popover pr-1 pl-3 text-custom-12 whitespace-nowrap text-popover-foreground shadow-md',
        className
      )}
    >
      <span>
        <span className="font-mono font-semibold">{shortCodeOf(pickedStream)}</span> picked: choose what it swaps with
      </span>
      <button
        type="button"
        aria-label="Let go"
        className="flex size-5 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setPicked(null)}
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
};
