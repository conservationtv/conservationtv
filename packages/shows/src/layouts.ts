export const GRID_UNITS = 6;

export const MAX_SLOTS = 6;

/** One position's rectangle on the grid, in units from the top left: `[column, row, width, height]`. */
export type SlotRect = readonly [column: number, row: number, width: number, height: number];

/** Each layout's positions in order, by its slot count: `LAYOUTS[0]` has none, `LAYOUTS[6]` six. */
export const LAYOUTS: readonly (readonly SlotRect[])[] = [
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

/** The layout with `slots` positions: none below one, six above six, and a fraction rounded down. */
export function layoutOf(slots: number): readonly SlotRect[] {
  const count = Math.min(Math.max(Math.floor(slots), 0), MAX_SLOTS);
  return LAYOUTS[count]!;
}
