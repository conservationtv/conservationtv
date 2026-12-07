import type { ComponentProps, FC } from 'react';
import { GRID_UNITS, type SlotRect } from '@conservationtv/shows';
import { cn } from '@conservationtv/ui/lib/utils';

export const LayoutGrid: FC<ComponentProps<'div'>> = ({ className, style, ...props }) => {
  return (
    <div
      className={cn('grid aspect-video w-full', className)}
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
