import type { ComponentProps, FC } from 'react';
import { GRID_UNITS, type ShowOrientation, type SlotRect } from '@conservationtv/shows';
import { cn } from '@conservationtv/ui/lib/utils';

// A show's layout drawn from the one table the broadcast is composed from (packages/shows/src/layouts.ts): the canvas,
// of the show's orientation, as a 6×6 grid, each position a rectangle on it. The layout picker and the controls' map of
// what is on screen are both drawn with these parts, so neither can disagree with what goes out.

export interface LayoutGridProps extends ComponentProps<'div'> {
  /** The show's orientation: its canvas is 16:9 when landscape, 9:16 when portrait. */
  orientation: ShowOrientation;
}

/** The canvas of the show's orientation, as the layout's grid: place a `LayoutCell` on it for each position. */
export const LayoutGrid: FC<LayoutGridProps> = ({ orientation, className, style, ...props }) => {
  return (
    <div
      data-orientation={orientation}
      className={cn('grid w-full', orientation === 'portrait' ? 'aspect-[9/16]' : 'aspect-video', className)}
      style={{
        gridTemplateColumns: `repeat(${String(GRID_UNITS)}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${String(GRID_UNITS)}, minmax(0, 1fr))`,
        ...style
      }}
      {...props}
    />
  );
};

export interface LayoutCellProps extends ComponentProps<'div'> {
  /** The position's rectangle on the grid, from the layout table. */
  rect: SlotRect;
}

/** One position of a layout, placed on its `LayoutGrid` where the table puts it. */
export const LayoutCell: FC<LayoutCellProps> = ({ rect, style, ...props }) => {
  const [column, row, width, height] = rect;
  return (
    <div
      style={{
        gridColumn: `${String(column + 1)} / span ${String(width)}`,
        gridRow: `${String(row + 1)} / span ${String(height)}`,
        ...style
      }}
      {...props}
    />
  );
};
