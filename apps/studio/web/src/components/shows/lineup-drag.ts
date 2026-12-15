import {
  createContext,
  use,
  useRef,
  useState,
  type RefObject,
  type Dispatch,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type SetStateAction
} from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';

import { useOrganisationId } from '@/hooks/use-organisation';
import { showQueryOptions, useSwapLineup, type LineupStream } from '@/queries/shows';

// Swapping a show's streams by hand, wherever they're drawn: a slot of its layout (useLineupSlot), or a source, a
// stream off screen listed elsewhere (useLineupSource). Drag one onto a target to swap them (with a mouse or pen), or
// press one and then another (by any pointer, a finger included, or by keyboard with Enter or Space; Escape lets go).
// Swaps name streams, never positions.
//
// What's dropped on is a target (useLineupDrop), found under the pointer by its `data-drop`: every slot is one, and so
// is each source's row and anything else that stands for a stream off screen. A slot's stream swaps with anything; a
// source's only with a slot, so one source never swaps with another. Handles and targets under one <ShowLineupDrag>
// (show-lineup-drag.tsx) share what's held, so a drag from one part drops on another, and it draws the ghost that
// follows the pointer (LineupDragGhost).
//
//   <ShowLineupDrag showId={showId}>
//     <ShowLayoutMap showId={showId} />
//     …a list of the rest, each a target with a source on it
//   </ShowLineupDrag>
//
// Everything is styled by marks (lineup-drag.css): the held handle wiggles, the targets it could go to fade back and
// the one under it comes up, the rest fade further, and the two swapped settle in with a pop.

/** A box on the page, in viewport pixels. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A stream being dragged by a pointer: which, from where, and onto which target it would drop. */
export interface Drag {
  streamId: string;
  /** Whether it was picked up from a source, which only a slot swaps with. */
  source: boolean;
  pointerId: number;
  /** Whether a finger made it: a touch only ever presses, so the page still scrolls under it. */
  touch: boolean;
  startX: number;
  startY: number;
  /**
   * How far it has moved, as of the last render. Between renders (while the target beneath stays the same) the ghost
   * is moved directly, so following the pointer never waits on React.
   */
  dx: number;
  dy: number;
  /** Whether it has moved far enough to be a drag rather than a press. */
  moving: boolean;
  /** The target under the pointer, by its `data-drop` key. */
  over: string | null;
  /** The handle as it was picked up, for the ghost: where, its classes and what it said. */
  box: Box;
  className: string;
  label: string;
  /** Let go: where the ghost settles (the target dropped on, or back home) before the drag is gone. */
  settling: Box | null;
}

/** How far a press moves before it is a drag, in CSS pixels. */
const DRAG_THRESHOLD = 4;

/** How long the ghost takes to settle once let go, and the swapped pair to pop; lineup-drag.css agrees. */
const SETTLE_MS = 240;
const LANDED_MS = 420;

/** A stream picked by a press, and whether it was picked as a source (which only a slot swaps with). */
interface Picked {
  streamId: string;
  source: boolean;
}

/** What a target is: a slot of the layout, or something standing for a stream off screen. */
export type DropKind = 'slot' | 'source';

export interface LineupDrag {
  /** The drag under way, if any; one whose stream has left the lineup is over. */
  drag: Drag | null;
  setDrag: Dispatch<SetStateAction<Drag | null>>;
  /** The stream picked by a press, waiting for another to swap with. */
  picked: Picked | null;
  setPicked: (picked: Picked | null) => void;
  /** What's held, by a moving drag or a press, until it's let go. */
  held: Picked | null;
  swap: ReturnType<typeof useSwapLineup>;
  /** Swaps two streams; after `delay` they pop into place. */
  swapStreams: (a: string, b: string, delay?: number) => void;
  /** The streams just swapped, popping into place. */
  landed: readonly string[];
  /** The picked stream, for saying what it is. */
  pickedStream: LineupStream | undefined;
  /** The ghost a moving drag carries, moved with the pointer without a render. */
  ghost: RefObject<HTMLDivElement | null>;
}

export const LineupDragContext = createContext<LineupDrag | null>(null);

/** The timeouts that pop a swapped pair into place and then clear it. */
interface LandedTimers {
  land?: number;
  clear?: number;
}

/** One show's swapping state: what's picked and dragged, and the swap. */
export function useLineupDragState(showId: string): LineupDrag {
  const organisationId = useOrganisationId();
  const swap = useSwapLineup(organisationId, showId);
  const lineupQuery = useSuspenseQuery({ ...showQueryOptions(organisationId, showId), select: show => show.lineup });
  const [picked, setPicked] = useState<Picked | null>(null);
  const [following, setDrag] = useState<Drag | null>(null);
  const [landed, setLanded] = useState<readonly string[]>([]);
  const timers = useRef<LandedTimers>({});
  const ghost = useRef<HTMLDivElement>(null);
  const inLineup = (streamId: string | undefined) => lineupQuery.data.find(stream => stream.streamId === streamId);
  // A drag whose stream has left the lineup (another member took it out) is over.
  const drag = inLineup(following?.streamId) ? following : null;
  const dragHeld = drag?.moving && !drag.settling ? { streamId: drag.streamId, source: drag.source } : null;

  const swapStreams = (a: string, b: string, delay = 0) => {
    swap.mutate({ a, b });
    window.clearTimeout(timers.current.land);
    window.clearTimeout(timers.current.clear);
    timers.current.land = window.setTimeout(() => {
      setLanded([a, b]);
      timers.current.clear = window.setTimeout(() => setLanded([]), LANDED_MS);
    }, delay);
  };

  return {
    drag,
    setDrag,
    picked,
    setPicked,
    held: dragHeld ?? (inLineup(picked?.streamId) ? picked : null),
    swap,
    swapStreams,
    landed,
    pickedStream: inLineup(picked?.streamId),
    ghost
  };
}

/** The swapping the handles under a <ShowLineupDrag> share. */
export function useLineupDrag(): LineupDrag {
  const shared = use(LineupDragContext);
  if (!shared) throw new Error('useLineupDrag needs a <ShowLineupDrag> above it');
  return shared;
}

/** What a handle is given: its marks, and its pointer and keyboard handlers. */
export interface LineupHandleProps {
  'data-picked': '' | undefined;
  'data-dragging': '' | undefined;
  'aria-pressed': boolean;
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: () => void;
  onLostPointerCapture: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

/** What a target is given: its key and stream, and the marks it's styled by while something is held. */
export interface LineupDropProps {
  'data-drop': string | undefined;
  'data-drop-kind': DropKind;
  'data-drop-stream': string | undefined;
  /** Something held could be swapped with it. */
  'data-eligible': '' | undefined;
  /** It's eligible and what's held was picked by a press, so pressing this swaps them (and hovering says so). */
  'data-armed': '' | undefined;
  /** The held stream would be swapped with it, were it let go now. */
  'data-target': '' | undefined;
  /** Something is held that it can't be swapped with. */
  'data-dimmed': '' | undefined;
  /** It was just swapped, and is popping into place. */
  'data-landed': '' | undefined;
}

/** What a slot is given: both a handle's props and a target's. */
export type LineupSlotProps = LineupHandleProps & LineupDropProps;

/**
 * A slot: a handle on the stream in it (or on nothing, for an empty slot, which is never dragged or dropped on), and a
 * target for any handle's drop. Spread on the element that's dragged and pressed.
 */
export function useLineupSlot(lineup: LineupDrag, stream: LineupStream | undefined): LineupSlotProps {
  return { ...useLineupDrop(lineup, stream, 'slot'), ...useHandle(lineup, stream, false) };
}

/**
 * A handle on a stream drawn somewhere other than the map: a source (`source`, a stream off screen, which only swaps
 * with a slot), or a stream on screen listed again. Dragged or pressed onto a target to swap them. Styled by
 * `data-picked` and `data-dragging` (left behind while its ghost is dragged).
 */
export function useLineupHandle(lineup: LineupDrag, stream: LineupStream, source: boolean): LineupHandleProps {
  return useHandle(lineup, stream, source);
}

/** A source: a handle on a stream off screen (useLineupHandle). */
export function useLineupSource(lineup: LineupDrag, stream: LineupStream): LineupHandleProps {
  return useHandle(lineup, stream, true);
}

/** What a target that's pressed as well as dropped on is given: a target's props, and the press. */
export interface LineupTargetProps extends LineupDropProps {
  onPointerDownCapture: (event: PointerEvent<HTMLElement>) => void;
  onClickCapture: (event: MouseEvent<HTMLElement>) => void;
}

/**
 * A target that isn't a handle itself, such as a row with a handle and other controls in it: while it's armed (a
 * stream was picked by a press that could swap with it), pressing anywhere on it swaps them, and its controls don't
 * take the press. A press on a handle inside it is the handle's own.
 */
export function useLineupTarget(
  lineup: LineupDrag,
  stream: LineupStream | undefined,
  kind: DropKind,
  key?: string
): LineupTargetProps {
  const drop = useLineupDrop(lineup, stream, kind, key);
  const { picked, setPicked, swapStreams } = lineup;
  const armed = drop['data-armed'] !== undefined;
  return {
    ...drop,
    // Keeps a select or button under the press from opening or taking focus.
    onPointerDownCapture: event => {
      if (armed && !inHandle(event)) event.preventDefault();
    },
    // Only an armed target's own press swaps, before a control under it sees the click: a handle in it presses itself.
    onClickCapture: event => {
      if (!armed || !picked || !stream || inHandle(event)) return;
      event.preventDefault();
      event.stopPropagation();
      swapStreams(picked.streamId, stream.streamId);
      setPicked(null);
    }
  };
}

/** Whether an event happened on a handle, which deals with its own presses. */
function inHandle(event: Pick<Event, 'target'>): boolean {
  return event.target instanceof Element && event.target.closest('.lineup-handle') !== null;
}

/**
 * A target: what a held stream swaps with when it's dropped here, `stream` (none, for one that never is). `key` tells
 * apart two targets for the same stream (a source's row, and a zone that stands for the next one off screen).
 */
export function useLineupDrop(
  lineup: LineupDrag,
  stream: LineupStream | undefined,
  kind: DropKind,
  key: string = kind
): LineupDropProps {
  const streamId = stream?.streamId;
  const dropKey = streamId === undefined ? undefined : `${key}:${streamId}`;
  return {
    'data-drop': dropKey,
    'data-drop-kind': kind,
    'data-drop-stream': streamId,
    ...holdMarks(lineup, streamId, dropKey, kind)
  };
}

/** The marks a target is styled by while something is held, and once it's just been swapped. */
function holdMarks(lineup: LineupDrag, streamId: string | undefined, dropKey: string | undefined, kind: DropKind) {
  const { drag, held, landed } = lineup;
  const eligible = canSwap(held, streamId, kind);
  const target = eligible && drag?.over === dropKey;
  const dimmed = held !== null && !eligible && streamId !== held.streamId;
  return {
    'data-eligible': mark(eligible && !target),
    'data-armed': mark(eligible && drag?.moving !== true),
    'data-target': mark(target),
    'data-dimmed': mark(dimmed),
    'data-landed': mark(streamId !== undefined && landed.includes(streamId))
  };
}

/** Whether what's held could be swapped with a target's stream: another stream, and a slot if it's a source. */
function canSwap(held: Picked | null, streamId: string | undefined, kind: DropKind): boolean {
  if (held === null || streamId === undefined || streamId === held.streamId) return false;
  return kind === 'slot' || !held.source;
}

function useHandle(lineup: LineupDrag, stream: LineupStream | undefined, source: boolean): LineupHandleProps {
  const { drag, setDrag, picked, setPicked, swapStreams, ghost } = lineup;
  const streamId = stream?.streamId;

  /**
   * A press: picks its stream, lets it go, or swaps it with the one picked; a source pressed after another source is
   * picked instead.
   */
  const press = () => {
    if (!stream || picked?.streamId === stream.streamId) return setPicked(null);
    if (picked === null || (source && picked.source)) return setPicked({ streamId: stream.streamId, source });
    swapStreams(picked.streamId, stream.streamId);
    setPicked(null);
  };

  return {
    'data-picked': mark(streamId !== undefined && picked?.streamId === streamId),
    // Left behind while its ghost is dragged, and until the ghost has settled.
    'data-dragging': mark(streamId !== undefined && drag?.moving === true && drag.streamId === streamId),
    'aria-pressed': picked !== null && picked.streamId === streamId,
    onPointerDown: event => startDrag(event, stream, source, setDrag),
    onPointerMove: event => moveDrag(event, drag, setDrag, ghost.current),
    // A press if it never moved, else a drop on whatever target it is over: the ghost settles there and the two pop
    // into place, or it goes back home.
    onPointerUp: event => {
      if (drag?.pointerId !== event.pointerId || drag.settling) return;
      if (!drag.moving) {
        setDrag(null);
        return press();
      }
      const beneath = targetBeneath(event, drag);
      const settling = restingBoxOf(beneath?.element ?? event.currentTarget);
      setDrag({ ...drag, over: beneath?.key ?? null, settling });
      window.setTimeout(() => setDrag(current => (current?.settling === settling ? null : current)), SETTLE_MS);
      if (beneath) swapStreams(drag.streamId, beneath.streamId, SETTLE_MS);
    },
    onPointerCancel: () => setDrag(current => (current?.settling ? current : null)),
    // After a pointer is let go too, by when the drag is already settling.
    onLostPointerCapture: () => setDrag(current => (current?.settling ? current : null)),
    onKeyDown: event => keyed(event, press, () => setPicked(null))
  };
}

/** A data attribute that is there or not. */
function mark(on: boolean): '' | undefined {
  return on ? '' : undefined;
}

/** Where an element is on the page. */
function boxOf(element: Element): Box {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { left, top, width, height };
}

/**
 * Where an element rests, unscaled: a target under a drag comes up to meet it (a `scale`), and lets go of that as the
 * ghost lands, so the ghost lands on the box it settles back to. Scaling keeps its centre.
 */
function restingBoxOf(element: HTMLElement): Box {
  const { left, top, width, height } = element.getBoundingClientRect();
  const restingWidth = element.offsetWidth;
  const restingHeight = element.offsetHeight;
  return {
    left: left + (width - restingWidth) / 2,
    top: top + (height - restingHeight) / 2,
    width: restingWidth,
    height: restingHeight
  };
}

/** Enter or Space presses a handle; Escape lets go of the one picked. */
function keyed(event: KeyboardEvent, press: () => void, cancel: () => void) {
  if (event.key === 'Escape') return cancel();
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  press();
}

/** Starts following a primary press on a handle with a stream; an empty slot can't be dragged. */
function startDrag(
  event: PointerEvent<HTMLElement>,
  stream: LineupStream | undefined,
  source: boolean,
  setDrag: (drag: Drag) => void
) {
  if (!event.isPrimary || event.button !== 0 || !stream) return;
  const touch = event.pointerType === 'touch';
  const element = event.currentTarget;
  if (!touch) {
    // A mouse or pen press would otherwise start selecting text, which a drag then sweeps across the page; keeping it
    // from doing so also keeps it from focusing the handle, so that's done here (so Escape reaches it), without the
    // focus ring a keyboard's focus has.
    event.preventDefault();
    element.focus({ preventScroll: true, focusVisible: false });
    element.setPointerCapture(event.pointerId);
  }
  setDrag({
    streamId: stream.streamId,
    source,
    pointerId: event.pointerId,
    touch,
    startX: event.clientX,
    startY: event.clientY,
    dx: 0,
    dy: 0,
    moving: false,
    over: null,
    box: boxOf(element),
    className: element.className,
    label: element.textContent ?? '',
    settling: null
  });
}

/**
 * Moves the ghost with the pointer, once it has gone far enough, and notes the target beneath it. The ghost is moved
 * directly; the drag is only set (and everything under <ShowLineupDrag> rendered again) when it starts moving or the
 * target beneath changes. A finger that goes as far is scrolling the page, and is no longer a press.
 */
function moveDrag(
  event: PointerEvent<HTMLElement>,
  drag: Drag | null,
  setDrag: (drag: Drag | null) => void,
  ghost: HTMLDivElement | null
) {
  if (drag?.pointerId !== event.pointerId || drag.settling) return;
  const dx = event.clientX - drag.startX;
  const dy = event.clientY - drag.startY;
  const far = Math.hypot(dx, dy) > DRAG_THRESHOLD;
  if (drag.touch) {
    if (far) setDrag(null);
    return;
  }
  if (drag.moving || far) follow(event, drag, dx, dy, setDrag, ghost);
}

/** Moves a moving drag's ghost to the pointer, and sets the drag if it has only just moved or is over another target. */
function follow(
  event: PointerEvent<HTMLElement>,
  drag: Drag,
  dx: number,
  dy: number,
  setDrag: (drag: Drag | null) => void,
  ghost: HTMLDivElement | null
) {
  ghost?.style.setProperty('translate', `${String(dx)}px ${String(dy)}px`);
  const over = targetBeneath(event, drag)?.key ?? null;
  if (!drag.moving || over !== drag.over) setDrag({ ...drag, dx, dy, moving: true, over });
}

/**
 * The target under the pointer that the drag could drop on: not its own stream, and a slot if it came from a source.
 * The ghost is never hit, so what's under it is found.
 */
function targetBeneath(event: PointerEvent<HTMLElement>, drag: Drag) {
  for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
    // Topmost first: skip what isn't in a target, the drag's own stream, and (from a source) anything but a slot.
    const target = element.closest<HTMLElement>('[data-drop]');
    if (!target) continue;
    const { drop: key, dropStream: streamId, dropKind: kind } = target.dataset;
    if (!key || !streamId || streamId === drag.streamId) continue;
    if (drag.source && kind !== 'slot') continue;
    return { key, streamId, element: target };
  }
  return null;
}
