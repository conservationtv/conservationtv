// The broadcast's orientations and layouts (docs/shows.md). A show has an orientation, chosen when it is made and never
// changed: landscape (1920×1080) or portrait (1080×1920). Its canvas is that size, and so is every layer stacked over
// it.
//
// For each orientation, and each slot count a show can have, from none to six, where each position sits on a 6×6 grid
// of the canvas, a unit being a sixth of it each way (320×180 of a landscape canvas, 180×320 of a portrait one). The
// show composes its grid from this table, and the studio draws its layout picker from the same one, so the two cannot
// disagree.
//
// Landscape: position 1 is always the largest.
//
//    1            2            3            4            5            6
//   ┌─────────┐  ┌────┬────┐  ┌────┬────┐  ┌────┬────┐  ┌──┬──────┐  ┌──┬──────┐
//   │         │  │    │    │  │    │ 2  │  │ 1  │ 2  │  │3 │  1   │  │2 │      │
//   │    1    │  │ 1  │ 2  │  │ 1  ├────┤  ├────┼────┤  ├──┤──────┤  ├──┤  1   │
//   │         │  │    │    │  │    │ 3  │  │ 3  │ 4  │  │4 │  2   │  │3 │      │
//   └─────────┘  └────┴────┘  └────┴────┘  └────┴────┘  ├──┤      │  ├──┼──┬───┤
//                                                       │5 │      │  │4 │5 │ 6 │
//                                                       └──┴──────┘  └──┴──┴───┘
//
// Portrait: position 1 is at the top, and the largest but in three, where the slots are equal bands, each close to
// 16:9 (1080×640), so a landscape camera loses little to the crop.
//
//    1          2          3          4          5          6
//   ┌──────┐  ┌──────┐  ┌──────┐  ┌──────┐  ┌──────┐  ┌──────┐
//   │      │  │      │  │  1   │  │      │  │      │  │      │
//   │      │  │  1   │  │      │  │  1   │  │  1   │  │  1   │
//   │  1   │  │      │  ├──────┤  │      │  │      │  ├───┬──┤
//   │      │  │      │  │  2   │  │      │  ├───┬──┤  │ 2 │3 │
//   │      │  ├──────┤  │      │  ├─┬──┬─┤  │ 2 │3 │  │   │  │
//   │      │  │  2   │  ├──────┤  │2│3 │4│  ├───┼──┤  ├─┬─┴┬─┤
//   │      │  │      │  │  3   │  │ │  │ │  │ 4 │5 │  │4│5 │6│
//   └──────┘  └──────┘  └──────┘  └─┴──┴─┘  └───┴──┘  └─┴──┴─┘

/** A show's orientation: what its canvas is, landscape or portrait. */
export type ShowOrientation = 'landscape' | 'portrait';

/** Every orientation a show can have. */
export const ORIENTATIONS = ['landscape', 'portrait'] as const satisfies readonly ShowOrientation[];

/** A canvas's size, in pixels. */
export interface CanvasSize {
  width: number;
  height: number;
}

/** Each orientation's canvas: what the show, and every layer over it, is drawn at. */
export const CANVASES = {
  landscape: { width: 1920, height: 1080 },
  portrait: { width: 1080, height: 1920 }
} as const satisfies Record<ShowOrientation, CanvasSize>;

/** The canvas a show of `orientation` is drawn at. */
export function canvasOf(orientation: ShowOrientation): CanvasSize {
  return CANVASES[orientation];
}

/** Whether `width` by `height` is an orientation's: exactly its canvas's proportions. */
export function fitsOrientation(orientation: ShowOrientation, width: number, height: number): boolean {
  const canvas = canvasOf(orientation);
  return width * canvas.height === height * canvas.width;
}

/** How many units the grid has each way. */
export const GRID_UNITS = 6;

/** The most slots a layout has. */
export const MAX_SLOTS = 6;

/** One position's rectangle on the grid, in units from the top left: `[column, row, width, height]`. */
export type SlotRect = readonly [column: number, row: number, width: number, height: number];

/** An orientation's layouts: each one's positions in order, by its slot count, `[0]` having none and `[6]` six. */
export type OrientationLayouts = readonly (readonly SlotRect[])[];

/** The landscape layouts. */
const LANDSCAPE: OrientationLayouts = [
  [],
  [[0, 0, 6, 6]],
  [
    [0, 0, 3, 6],
    [3, 0, 3, 6]
  ],
  [
    [0, 0, 3, 6],
    [3, 0, 3, 3],
    [3, 3, 3, 3]
  ],
  [
    [0, 0, 3, 3],
    [3, 0, 3, 3],
    [0, 3, 3, 3],
    [3, 3, 3, 3]
  ],
  [
    [2, 0, 4, 3],
    [2, 3, 4, 3],
    [0, 0, 2, 2],
    [0, 2, 2, 2],
    [0, 4, 2, 2]
  ],
  [
    [2, 0, 4, 4],
    [0, 0, 2, 2],
    [0, 2, 2, 2],
    [0, 4, 2, 2],
    [2, 4, 2, 2],
    [4, 4, 2, 2]
  ]
];

/** The portrait layouts. */
const PORTRAIT: OrientationLayouts = [
  [],
  [[0, 0, 6, 6]],
  [
    [0, 0, 6, 4],
    [0, 4, 6, 2]
  ],
  [
    [0, 0, 6, 2],
    [0, 2, 6, 2],
    [0, 4, 6, 2]
  ],
  [
    [0, 0, 6, 4],
    [0, 4, 2, 2],
    [2, 4, 2, 2],
    [4, 4, 2, 2]
  ],
  [
    [0, 0, 6, 4],
    [0, 4, 3, 1],
    [3, 4, 3, 1],
    [0, 5, 3, 1],
    [3, 5, 3, 1]
  ],
  [
    [0, 0, 6, 3],
    [0, 3, 3, 2],
    [3, 3, 3, 2],
    [0, 5, 2, 1],
    [2, 5, 2, 1],
    [4, 5, 2, 1]
  ]
];

/** Each orientation's layouts, by slot count. */
export const LAYOUTS = {
  landscape: LANDSCAPE,
  portrait: PORTRAIT
} as const satisfies Record<ShowOrientation, OrientationLayouts>;

/** An orientation's layout with `slots` positions: none below one, six above six, and a fraction rounded down. */
export function layoutOf(orientation: ShowOrientation, slots: number): readonly SlotRect[] {
  const count = Math.min(Math.max(Math.floor(slots), 0), MAX_SLOTS);
  return LAYOUTS[orientation][count]!;
}
