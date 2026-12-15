import { useState, type FC, type ReactNode } from 'react';
import {
  MoqPlaybackAttachContext,
  MoqPlaybackContext,
  type MoqPlaybackHandle
} from '@/components/streams/moq-playback-context';

export interface MoqPlaybackProps {
  /** A `MoqPlayer`, and the parts that show or steer what it plays. */
  children: ReactNode;
}

/**
 * Holds the player a `MoqPlayer` within runs, for the parts beside it that show or steer what it plays
 * (moq-playback-context.ts). One player to each.
 */
export const MoqPlayback: FC<MoqPlaybackProps> = ({ children }) => {
  const [handle, setHandle] = useState<MoqPlaybackHandle | undefined>(undefined);
  return (
    <MoqPlaybackAttachContext value={setHandle}>
      <MoqPlaybackContext value={handle}>{children}</MoqPlaybackContext>
    </MoqPlaybackAttachContext>
  );
};
