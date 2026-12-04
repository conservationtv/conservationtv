import { createContext, use, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';

import { useOrganisationId } from '@/hooks/use-organisation';
import { showQueryOptions, useSwapLineup, type LineupStream } from '@/queries/shows';

// Swapping a show's streams by hand, wherever they're drawn: a slot of its layout (useLineupSlot), or a source, a
// stream off screen listed elsewhere (useLineupSource). Drag one onto a slot to swap them (with a mouse or pen), or
// press one and then a slot (by any pointer, a finger included, or by keyboard with Enter or Space; Escape lets go).
// Swaps name streams, never positions. Only slots are dropped on, found under the pointer by their
// `data-slot-stream`: a source goes onto a slot, never onto another source. Handles under one <ShowLineupDrag>
// (show-lineup-drag.tsx) share what's picked and dragged, so a drag from one part can be dropped on another; a handle
// with none above it has its own.
//
//   <ShowLineupDrag showId={showId}>
//     <ShowLayoutMap showId={showId} />
//     …a list of the rest, each a source (useLineupSource)
//   </ShowLineupDrag>

/** A stream being dragged by a pointer: which, how far it has moved, and onto which stream it would drop. */
interface Drag {
  streamId: string;
  pointerId: number;
  /** Whether a finger made it: a touch only ever presses, so the page still scrolls under it. */
  touch: boolean;
  startX: number;
  startY: number;
  dx: number;
  dy: number;
  /** Whether it has moved far enough to be a drag rather than a press. */
  moving: boolean;
  over: string | null;
}

/** How far a press moves before it is a drag, in CSS pixels. */
const DRAG_THRESHOLD = 4;

/** A stream picked by a press, and whether it was picked as a source (which only a slot swaps with). */
interface Picked {
  streamId: string;
  source: boolean;
}

export interface LineupDrag {
  /** The drag under way, if any; one whose stream has left the lineup is over. */
  drag: Drag | null;
  setDrag: (drag: Drag | null) => void;
  /** The stream picked by a press, waiting for another to swap with. */
  picked: Picked | null;
  setPicked: (picked: Picked | null) => void;
  swap: ReturnType<typeof useSwapLineup>;
  /** The picked stream, for saying what it is. */
  pickedStream: LineupStream | undefined;
}

export const LineupDragContext = createContext<LineupDrag | null>(null);

/** One show's swapping state: what's picked and dragged, and the swap. */
export function useLineupDragState(showId: string): LineupDrag {
  const organisationId = useOrganisationId();
  const swap = useSwapLineup(organisationId, showId);
  const lineupQuery = useSuspenseQuery({ ...showQueryOptions(organisationId, showId), select: show => show.lineup });
  const [picked, setPicked] = useState<Picked | null>(null);
  const [following, setDrag] = useState<Drag | null>(null);
  const inLineup = (streamId: string | undefined) => lineupQuery.data.find(stream => stream.streamId === streamId);
  return {
    // A drag whose stream has left the lineup (another member took it out) is over.
    drag: inLineup(following?.streamId) ? following : null,
    setDrag,
    picked,
    setPicked,
    swap,
    pickedStream: inLineup(picked?.streamId)
  };
}

/** The swapping the handles share, from the <ShowLineupDrag> above; or its own, with none. */
export function useLineupDrag(showId: string): LineupDrag {
  const shared = use(LineupDragContext);
  const own = useLineupDragState(showId);
  return shared ?? own;
}

/** What a handle is given: its marks, where a drag has moved it, and its pointer and keyboard handlers. */
export interface LineupHandleProps {
  'data-picked': '' | undefined;
  'data-dragging': '' | undefined;
  'data-target': '' | undefined;
  'aria-pressed': boolean;
  style: CSSProperties | undefined;
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: () => void;
  onLostPointerCapture: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

/** What a slot is given: a handle's props, and the stream it's dropped on as. */
export interface LineupSlotProps extends LineupHandleProps {
  'data-slot-stream': string | undefined;
}

/**
 * A slot: a handle on the stream in it (or on nothing, for an empty slot, which is only ever dropped on and does
 * nothing), and a target for any handle's drop. Spread on the element that's dragged and pressed. Styled by its
 * marks: `data-picked`, `data-dragging` and `data-target` (what a drag would drop on).
 */
export function useLineupSlot(lineup: LineupDrag, stream: LineupStream | undefined): LineupSlotProps {
  return { 'data-slot-stream': stream?.streamId, ...useHandle(lineup, stream, false) };
}

/**
 * A source: a handle on a stream off screen, dragged or pressed onto a slot to swap them; never a target itself, so
 * one source never swaps with another. Styled by `data-picked` and `data-dragging`.
 */
export function useLineupSource(lineup: LineupDrag, stream: LineupStream): LineupHandleProps {
  return useHandle(lineup, stream, true);
}

function useHandle(lineup: LineupDrag, stream: LineupStream | undefined, source: boolean): LineupHandleProps {
  const { drag, setDrag, picked, setPicked, swap } = lineup;

  /**
   * A press: picks its stream, lets it go, or swaps it with the one picked; a source pressed after another source is
   * picked instead.
   */
  const press = () => {
    if (!stream || picked?.streamId === stream.streamId) return setPicked(null);
    if (picked === null || (source && picked.source)) return setPicked({ streamId: stream.streamId, source });
    swap.mutate({ a: picked.streamId, b: stream.streamId });
    setPicked(null);
  };

  return {
    ...marksOf(stream, picked?.streamId ?? null, drag),
    'aria-pressed': picked !== null && picked.streamId === stream?.streamId,
    style: dragOffset(stream, drag),
    onPointerDown: event => startDrag(event, stream, setDrag),
    onPointerMove: event => moveDrag(event, drag, setDrag),
    // A press if it never moved, else a drop on whatever slot it is over.
    onPointerUp: event => {
      const ended = endDrag(event, drag, setDrag);
      if (ended === 'press') return press();
      if (ended?.over) swap.mutate({ a: ended.streamId, b: ended.over });
    },
    onPointerCancel: () => setDrag(null),
    // After a pointer is let go too, by when the drag is already over.
    onLostPointerCapture: () => setDrag(null),
    onKeyDown: event => keyed(event, press, () => setPicked(null))
  };
}

/**
 * The marks a handle is styled by: whether its stream is picked, is being dragged, or is what the drag would drop on.
 * Only a drag that has moved past the threshold marks anything, and a handle is never its own drag's target.
 */
function marksOf(stream: LineupStream | undefined, picked: string | null, drag: Drag | null) {
  const streamId = stream?.streamId;
  const moving = drag?.moving === true && streamId !== undefined;
  const dragging = moving && drag.streamId === streamId;
  return {
    'data-picked': mark(streamId !== undefined && picked === streamId),
    'data-dragging': mark(dragging),
    'data-target': mark(moving && !dragging && drag.over === streamId)
  };
}

/** A data attribute that is there or not. */
function mark(on: boolean): '' | undefined {
  return on ? '' : undefined;
}

/** Where the dragged handle has been moved to, following the pointer; nothing for any other. */
function dragOffset(stream: LineupStream | undefined, drag: Drag | null): CSSProperties | undefined {
  if (!drag?.moving || drag.streamId !== stream?.streamId) return undefined;
  return { transform: `translate(${String(drag.dx)}px, ${String(drag.dy)}px)` };
}

/** Enter or Space presses a handle; Escape lets go of the one picked. */
function keyed(event: KeyboardEvent, press: () => void, cancel: () => void) {
  if (event.key === 'Escape') return cancel();
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  press();
}

/** Starts following a primary press on a handle with a stream; an empty slot can't be dragged. */
function startDrag(event: PointerEvent<HTMLElement>, stream: LineupStream | undefined, setDrag: (drag: Drag) => void) {
  if (!event.isPrimary || event.button !== 0 || !stream) return;
  const touch = event.pointerType === 'touch';
  if (!touch) event.currentTarget.setPointerCapture(event.pointerId);
  setDrag({
    streamId: stream.streamId,
    pointerId: event.pointerId,
    touch,
    startX: event.clientX,
    startY: event.clientY,
    dx: 0,
    dy: 0,
    moving: false,
    over: null
  });
}

/**
 * Moves the dragged handle with the pointer, once it has gone far enough, and notes the stream beneath it. A finger
 * that goes as far is scrolling the page, and is no longer a press.
 */
function moveDrag(event: PointerEvent<HTMLElement>, drag: Drag | null, setDrag: (drag: Drag | null) => void) {
  if (drag?.pointerId !== event.pointerId) return;
  const dx = event.clientX - drag.startX;
  const dy = event.clientY - drag.startY;
  const far = Math.hypot(dx, dy) > DRAG_THRESHOLD;
  if (drag.touch) {
    if (far) setDrag(null);
    return;
  }
  const moving = drag.moving || far;
  setDrag({ ...drag, dx, dy, moving, over: moving ? streamBeneath(event, drag.streamId) : null });
}

/**
 * Ends a drag: `'press'` if it never moved far enough to be one, the drag (with the stream it was dropped on, if any)
 * if it did, or null if this pointer wasn't dragging.
 */
function endDrag(event: PointerEvent<HTMLElement>, drag: Drag | null, setDrag: (drag: null) => void) {
  if (drag?.pointerId !== event.pointerId) return null;
  setDrag(null);
  if (!drag.moving) return 'press' as const;
  return { ...drag, over: streamBeneath(event, drag.streamId) };
}

/** The stream in the slot under the pointer, other than the one being dragged (which moves with it). */
function streamBeneath(event: PointerEvent<HTMLElement>, dragged: string): string | null {
  for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
    const handle = element.closest<HTMLElement>('[data-slot-stream]');
    const streamId = handle?.dataset.slotStream;
    if (streamId && streamId !== dragged) return streamId;
  }
  return null;
}
