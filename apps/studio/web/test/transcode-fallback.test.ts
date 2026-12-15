import { describe, expect, it } from 'vitest';
import {
  awaitsFallback,
  type FallbackState,
  fallbackOf,
  keepsFallback,
  watchedBroadcast
} from '../src/components/streams/transcode-fallback.ts';

// A player told to watch `moq transcode`'s broadcast, `live.hang/transcode.hang`, falls back to the publisher's,
// `live.hang`, while the relay it is connected to says the transcoder's is not there, and tries it again on a fresh
// connection.

const TRANSCODED = 'live.hang/transcode.hang';

/** A player watching the transcoder's broadcast, connected, and told it is not there. */
function state(change: Partial<FallbackState> = {}): FallbackState {
  return { requested: TRANSCODED, fellBack: false, connection: 'connected', broadcast: 'offline', ...change };
}

describe("a transcoder's broadcast", () => {
  it("falls back to the publisher's broadcast it is beside, and nothing else does", () => {
    expect(fallbackOf(TRANSCODED)).toBe('live.hang');
    expect(fallbackOf('cam/live.hang/transcode.hang')).toBe('cam/live.hang');
    expect(fallbackOf('live.hang')).toBeUndefined();
    expect(fallbackOf('/transcode.hang')).toBeUndefined();
  });

  it('is watched until the player falls back, then the publisher’s is', () => {
    expect(watchedBroadcast(TRANSCODED, false)).toBe(TRANSCODED);
    expect(watchedBroadcast(TRANSCODED, true)).toBe('live.hang');
    expect(watchedBroadcast('live.hang', true)).toBe('live.hang');
  });

  it('is waited on to fall back from only while a connected relay says it is not there', () => {
    expect(awaitsFallback(state())).toBe(true);
    expect(awaitsFallback(state({ connection: 'connecting' }))).toBe(false);
    expect(awaitsFallback(state({ connection: 'disconnected' }))).toBe(false);
    for (const broadcast of ['connecting', 'loading', 'live', 'error', 'unsupported'] as const) {
      expect(awaitsFallback(state({ broadcast }))).toBe(false);
    }
  });

  it('is not waited on once the player has fallen back, nor for a broadcast with nothing to fall back to', () => {
    expect(awaitsFallback(state({ fellBack: true }))).toBe(false);
    expect(awaitsFallback(state({ requested: 'live.hang' }))).toBe(false);
  });

  it('is tried again on a fresh connection, and the fallback kept while connected', () => {
    expect(keepsFallback('connected')).toBe(true);
    expect(keepsFallback('connecting')).toBe(false);
    expect(keepsFallback('disconnected')).toBe(false);
  });
});
