import { createContext, use } from 'react';

import type { useSetShowFrame, ShowFrame } from '@/queries/shows';

// What a frame card's parts share (./show-frames.tsx): which show and layout it is, what it is drawn with, and the
// choice of another, whose failure the card says.

/** One layout's frame, for the parts placed in its card. */
export interface FrameScope {
  showId: string;
  frame: ShowFrame;
  /** Choosing the layout's frame, for this card alone: its failure is this card's. */
  choose: ReturnType<typeof useSetShowFrame>;
  /** Asks for a PNG from this computer, and gives it to the layout once one is picked. */
  pick: () => void;
}

export const FrameScopeContext = createContext<FrameScope | null>(null);

export function useFrameScope(): FrameScope {
  const scope = use(FrameScopeContext);
  if (scope === null) throw new Error('Frame parts are placed inside <ShowFrames>');
  return scope;
}

/** A picture as base64, as the API takes a frame. */
export async function pictureData(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
