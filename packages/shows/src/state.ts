export type BroadcastCard = 'loading' | 'offline';

export interface BroadcastStream {
  organisationId: string;
  streamId: string;
  name: string;
  /** Its short code, at most four characters, if it has one. */
  code: string | null;
  card: BroadcastCard;
}

export interface BroadcastTakeover extends BroadcastStream {
  live: boolean;
}

export interface BroadcastChannel {
  volumeDb: number;
  muted: boolean;
  syncOffsetMs: number;
  from: string | null;
}

export interface BroadcastMix {
  volumeDb: number;
  muted: boolean;
}

export interface BroadcastState {
  slots: number;
  cameras: BroadcastStream[];
  takeover: BroadcastTakeover | null;
  /**
   * How each stream that can be heard is mixed, by stream ID: every stream placed with its picture, and every stream
   * placed for its sound alone (`soundSources`). A stream whose sound comes `from` another is placed without its own.
   */
  audio: Record<string, BroadcastChannel>;
  /** The show's own mix: its level over every channel, and whether all of it is muted. */
  mix: BroadcastMix;
  exposures?: Record<string, string>;
}

export interface ScenePictures {
  /** The grid's cameras, unless a takeover is live, which releases them. */
  main: string[];
  takeover: string[];
}

/** The streams each scene places with their pictures, by ID: the grid unless a takeover is live, and the takeover. */
export function scenePictures(state: Pick<BroadcastState, 'cameras' | 'takeover'>): ScenePictures {
  const main = state.takeover?.live ? [] : state.cameras.map(camera => camera.streamId);
  const takeover = state.takeover === null ? [] : [state.takeover.streamId];
  return { main, takeover };
}

export function soundFrom(audio: Readonly<Record<string, BroadcastChannel>>, streamId: string): string | undefined {
  const from = audio[streamId]?.from ?? null;
  return from === null || from === streamId ? undefined : from;
}

/**
 * The streams a scene places for their sound alone, by ID, given the streams it places with their pictures: each one
 * whose sound a pictured stream brings, once, unless the scene already hears it with its picture.
 */
export function soundSources(pictures: readonly string[], audio: Readonly<Record<string, BroadcastChannel>>): string[] {
  const heard = new Set(pictures.filter(streamId => soundFrom(audio, streamId) === undefined));
  const brought = pictures.flatMap(streamId => soundFrom(audio, streamId) ?? []);
  return [...new Set(brought)].filter(streamId => !heard.has(streamId));
}

/**
 * The streams a state places, by ID: the takeover source while one is armed, the grid's cameras unless a takeover is
 * live, which releases them, and each stream either scene places for its sound alone. What an output may read is
 * authorised from this, so the composition and the reads cannot drift.
 */
export function placedStreams(state: BroadcastState): string[] {
  const { main, takeover } = scenePictures(state);
  const sounds = [...soundSources(main, state.audio), ...soundSources(takeover, state.audio)];
  return [...new Set([...main, ...takeover, ...sounds])];
}
