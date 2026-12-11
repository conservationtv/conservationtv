import type { Net, Status } from '@moq/watch';

// A delivery with made sizes is read from the broadcast upstream's `moq transcode` publishes beside its publisher's,
// `<delivery>/live.hang/transcode.hang` (the studio API names it), whose catalog holds the made sizes and refers to
// every picture of the publisher's. The transcoder is a process of its own beside the publisher, so it may not be up
// yet (or at all) while the publisher is: the player then plays the publisher's broadcast, `live.hang`, the camera's
// own pictures alone. It falls back once the relay it is connected to has said for `FALLBACK_AFTER_MS` that the
// transcoder's broadcast is not there, and tries it again each time it connects afresh (a relay moved to, or one that
// came back).
//
// While it waits to fall back, a relay without the transcoder's broadcast is not taken to have stalled: the player
// moves to the next relay (moveOn) only once the publisher's own broadcast is not there either.

/** What `moq transcode` adds to the broadcast it reads, to name the one it publishes beside it. */
export const TRANSCODE_SUFFIX = '/transcode.hang';

/** How long a connected relay may say the transcoder's broadcast is not there before the player falls back. */
export const FALLBACK_AFTER_MS = 3_000;

/** The publisher's broadcast a transcoder's (`<broadcast>/transcode.hang`) is beside; none for any other. */
export function fallbackOf(requested: string): string | undefined {
  if (!requested.endsWith(TRANSCODE_SUFFIX)) return undefined;
  const parent = requested.slice(0, -TRANSCODE_SUFFIX.length);
  return parent === '' ? undefined : parent;
}

/** The broadcast to play: the one asked for, or once fallen back, the publisher's it is beside. */
export function watchedBroadcast(requested: string, fellBack: boolean): string {
  return fellBack ? (fallbackOf(requested) ?? requested) : requested;
}

/** Where a player stands on falling back, as the connection and its broadcast say. */
export interface FallbackState {
  requested: string;
  fellBack: boolean;
  connection: Net.Connection.Status;
  broadcast: Status;
}

/**
 * Whether the player is waiting to fall back: connected, playing the transcoder's broadcast, and told it is not there.
 * Once that has lasted `FALLBACK_AFTER_MS`, it falls back.
 */
export function awaitsFallback(state: FallbackState): boolean {
  if (state.fellBack || fallbackOf(state.requested) === undefined) return false;
  return state.connection === 'connected' && state.broadcast === 'offline';
}

/**
 * Whether a player that fell back stays on the publisher's broadcast: while it is connected. A connection made afresh
 * tries the transcoder's broadcast again.
 */
export function keepsFallback(connection: Net.Connection.Status): boolean {
  return connection === 'connected';
}
