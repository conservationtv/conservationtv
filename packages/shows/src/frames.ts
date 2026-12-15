import { MAX_SLOTS, type ShowOrientation } from './layouts.ts';

// The frames the grid draws over its cameras (docs/shows.md): one picture the size of the canvas for each layout of
// two to six slots, transparent but for what divides and borders the slots, drawn over the cameras and under their
// names. Each such landscape layout has a default, in the show's bundle (`assets/frames/`); a portrait one has none
// until one is drawn. A show may have its own instead, or none. A layout of one slot, or none, has no frame.

/** The fewest slots a layout has for it to have a frame. */
export const MIN_FRAMED_SLOTS = 2;

/** Each layout that has a frame, by its slot count. */
export const FRAMED_LAYOUTS = [2, 3, 4, 5, 6] as const;

/** A layout that has a frame, by its slot count. */
export type FramedLayout = (typeof FRAMED_LAYOUTS)[number];

/** Whether a layout of `slots` has a frame. */
export function isFramedLayout(slots: number): slots is FramedLayout {
  return Number.isInteger(slots) && slots >= MIN_FRAMED_SLOTS && slots <= MAX_SLOTS;
}

/**
 * The default frame of an orientation's layout: an asset of the show's bundle, or null where the orientation has none.
 */
export function defaultFrame(orientation: ShowOrientation, slots: FramedLayout): string | null {
  return orientation === 'landscape' ? `frames/frame-${String(slots)}-cams.png` : null;
}

/**
 * A show's own choice of frame for each layout it has chosen for: an asset the show's setup lists, or null for no
 * frame. A layout left out has its default.
 */
export type ShowFrames = Partial<Record<FramedLayout, string | null>>;

/** The frame an orientation's layout of `slots` is drawn with: its own, its default, or none (null). */
export function frameOf(frames: ShowFrames | undefined, orientation: ShowOrientation, slots: number): string | null {
  if (!isFramedLayout(slots)) return null;
  const chosen = frames?.[slots];
  return chosen === undefined ? defaultFrame(orientation, slots) : chosen;
}
