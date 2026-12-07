import { createContext, use } from 'react';

import type { PresetPicture } from '@/queries/cameras';

export interface CameraPictureValue {
  frame: (element: HTMLElement | null) => void;
  /**
   * A still of what the camera shows now, small enough to keep as a thumbnail; null when there is no video to take
   * one from. Throws where the video is there but can't be read.
   */
  capture: () => PresetPicture | null;
}

export const CameraPictureContext = createContext<CameraPictureValue | null>(null);

/** The camera's picture, or null outside a control session: nothing there takes stills. */
export function useCameraPicture(): CameraPictureValue | null {
  return use(CameraPictureContext);
}
