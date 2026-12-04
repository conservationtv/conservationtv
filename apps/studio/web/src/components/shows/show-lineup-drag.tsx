import type { FC, ReactNode } from 'react';

import { LineupDragContext, useLineupDragState } from '@/components/shows/lineup-drag';

export interface ShowLineupDragProps {
  showId: string;
  children: ReactNode;
}

/**
 * Shares one show's swapping between every handle under it (lineup-drag.ts), so a stream dragged from one part drops
 * on another. Suspends until the show has loaded.
 */
export const ShowLineupDrag: FC<ShowLineupDragProps> = ({ showId, children }) => {
  const value = useLineupDragState(showId);
  return <LineupDragContext value={value}>{children}</LineupDragContext>;
};
