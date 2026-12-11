import { createContext, use, useSyncExternalStore } from 'react';
import type { Player, Signals } from '@moq/watch';

// The player a `MoqPlayer` is running, for parts placed beside it that show or steer what it plays (the picture menu,
// moq-rendition-choice.tsx), through a `MoqPlayback` (moq-playback.tsx). Optional: a player with no `MoqPlayback` above
// it plays the same, and parts with none above them have nothing to show. The player is only ever handed up; nothing
// here reaches into the player's own choices but `chosen`, which the player made for this.

/** What a running player lets the parts beside it see and steer. */
export interface MoqPlaybackHandle {
  player: Player;
  /**
   * The rendition chosen over the one closest to the size the player is drawn at, by its catalog name; undefined, the
   * default, to follow the drawn size. A name its catalog doesn't list is passed over for the drawn size.
   */
  chosen: Signals.Signal<string | undefined>;
}

/** Hand the running player up, and undefined once it stops. */
export type MoqPlaybackAttach = (handle: MoqPlaybackHandle | undefined) => void;

export const MoqPlaybackAttachContext = createContext<MoqPlaybackAttach | undefined>(undefined);
export const MoqPlaybackContext = createContext<MoqPlaybackHandle | undefined>(undefined);

/** Where a `MoqPlayer` hands its running player up to, if anything above wants it. */
export function useMoqPlaybackAttach(): MoqPlaybackAttach | undefined {
  return use(MoqPlaybackAttachContext);
}

/** The player running within the nearest `MoqPlayback`, once it is. */
export function useMoqPlayback(): MoqPlaybackHandle | undefined {
  return use(MoqPlaybackContext);
}

/** A signal's value, kept current; `fallback` without a signal. */
export function useSignalValue<T>(signal: Signals.Getter<T> | undefined, fallback: T): T {
  return useSyncExternalStore(
    notify => signal?.subscribe(() => notify()) ?? noop,
    () => (signal ? signal.peek() : fallback)
  );
}

function noop() {}
