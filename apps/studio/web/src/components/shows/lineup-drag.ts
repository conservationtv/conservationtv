import { createContext, use, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';

import { useOrganisationId } from '@/hooks/use-organisation';
import { showQueryOptions, useSwapLineup, type LineupStream } from '@/queries/shows';

interface Drag {
  streamId: string;
  pointerId: number;
  /** Whether a finger made it: a touch only ever presses, so the page still scrolls under it. */
  touch: boolean;
  startX: number;
  startY: number;
  dx: number;
  dy: number;
  moving: boolean;
  over: string | null;
}

const DRAG_THRESHOLD = 4;

interface Picked {
  streamId: string;
  source: boolean;
}

export interface LineupDrag {
  /** The drag under way, if any; one whose stream has left the lineup is over. */
  drag: Drag | null;
  setDrag: (drag: Drag | null) => void;
  picked: Picked | null;
  setPicked: (picked: Picked | null) => void;
  swap: ReturnType<typeof useSwapLineup>;
  pickedStream: LineupStream | undefined;
}

export const LineupDragContext = createContext<LineupDrag | null>(null);

export function useLineupDragState(showId: string): LineupDrag {
  const organisationId = useOrganisationId();
  const swap = useSwapLineup(organisationId, showId);
  const lineupQuery = useSuspenseQuery({ ...showQueryOptions(organisationId, showId), select: show => show.lineup });
  const [picked, setPicked] = useState<Picked | null>(null);
  const [following, setDrag] = useState<Drag | null>(null);
  const inLineup = (streamId: string | undefined) => lineupQuery.data.find(stream => stream.streamId === streamId);
  return {
    drag: inLineup(following?.streamId) ? following : null,
    setDrag,
    picked,
    setPicked,
    swap,
    pickedStream: inLineup(picked?.streamId)
  };
}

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
    onPointerUp: event => {
      const ended = endDrag(event, drag, setDrag);
      if (ended === 'press') return press();
      if (ended?.over) swap.mutate({ a: ended.streamId, b: ended.over });
    },
    onPointerCancel: () => setDrag(null),
    onLostPointerCapture: () => setDrag(null),
    onKeyDown: event => keyed(event, press, () => setPicked(null))
  };
}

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

function dragOffset(stream: LineupStream | undefined, drag: Drag | null): CSSProperties | undefined {
  if (!drag?.moving || drag.streamId !== stream?.streamId) return undefined;
  return { transform: `translate(${String(drag.dx)}px, ${String(drag.dy)}px)` };
}

function keyed(event: KeyboardEvent, press: () => void, cancel: () => void) {
  if (event.key === 'Escape') return cancel();
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  press();
}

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

function endDrag(event: PointerEvent<HTMLElement>, drag: Drag | null, setDrag: (drag: null) => void) {
  if (drag?.pointerId !== event.pointerId) return null;
  setDrag(null);
  if (!drag.moving) return 'press' as const;
  return { ...drag, over: streamBeneath(event, drag.streamId) };
}

function streamBeneath(event: PointerEvent<HTMLElement>, dragged: string): string | null {
  for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
    const handle = element.closest<HTMLElement>('[data-slot-stream]');
    const streamId = handle?.dataset.slotStream;
    if (streamId && streamId !== dragged) return streamId;
  }
  return null;
}
