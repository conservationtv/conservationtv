import { describe, expect, it } from 'vitest';
import {
  MAX_TARGET_MS,
  MOQ_EPOCH_UNIX_MILLIS,
  syncDelays,
  type SyncClocks,
  type SyncMember,
  targetOf,
  wallOf
} from '../src/components/streams/sync-group-delay.ts';

// A sync group's delays: every member the same distance behind capture, the most any needs, moved only by more than
// 50 ms, capped at 2 s, and members without a clock left on "auto".

const CLOCKS: SyncClocks = { now: 1_800_000_000_000, perfNow: 50_000 };

/**
 * A member whose frames arrive `behind` ms after capture and that needs `need` ms of its own: its media clock zero is
 * at `now − 10 s` in wall time, and arrived at `perfNow − 10 s + behind`.
 */
function member(behind: number, need: number): SyncMember {
  return { wall: CLOCKS.now - 10_000, reference: CLOCKS.perfNow - 10_000 + behind, need };
}

describe('a sync group', () => {
  it('plays every member as far behind capture as the one that needs most', () => {
    const { target, delays } = syncDelays(
      { a: member(100, 150), b: member(400, 100), c: member(250, 300) },
      CLOCKS,
      undefined
    );
    expect(target).toBe(550);
    expect(delays).toEqual({ a: 450, b: 150, c: 300 });
    // Each member plays its frames `target` behind capture: what its path costs and its delay together.
    expect(100 + delays.a!).toBe(550);
    expect(400 + delays.b!).toBe(550);
  });

  it('leaves a member whose broadcast has no clock, or that is not playing, on "auto", counting for nothing', () => {
    const unclocked = { ...member(5_000, 100), wall: undefined };
    const starting = { ...member(5_000, 100), reference: undefined };
    const { target, delays } = syncDelays({ a: member(100, 100), unclocked, starting }, CLOCKS, undefined);
    expect(target).toBe(200);
    expect(delays).toEqual({ a: 100, unclocked: undefined, starting: undefined });
    expect(syncDelays({ unclocked }, CLOCKS, undefined)).toEqual({
      target: undefined,
      delays: { unclocked: undefined }
    });
  });

  it('moves its target only when it changes by more than 50 ms', () => {
    const members = [member(100, 150), member(400, 100)];
    // The group wants 500: within 50 ms of where it is, it stays there; beyond, it moves.
    expect(targetOf(members, CLOCKS, 520)).toBe(520);
    expect(targetOf(members, CLOCKS, 450)).toBe(450);
    expect(targetOf(members, CLOCKS, 550)).toBe(550);
    expect(targetOf(members, CLOCKS, 449)).toBe(500);
    expect(targetOf(members, CLOCKS, 551)).toBe(500);
  });

  it('is capped at 2 s, and a member that needs more falls out of it onto "auto"', () => {
    const { target, delays } = syncDelays({ near: member(100, 100), far: member(2_500, 100) }, CLOCKS, undefined);
    expect(target).toBe(MAX_TARGET_MS);
    expect(delays).toEqual({ near: 1_900, far: undefined });
  });

  it('reckons behind from the wall clock and the page clock alike, whenever it looks', () => {
    // A second later on both clocks, the same member is just as far behind: its reference does not move.
    const later = { now: CLOCKS.now + 1_000, perfNow: CLOCKS.perfNow + 1_000 };
    const members = { a: member(100, 150), b: member(400, 100) };
    expect(syncDelays(members, later, undefined)).toEqual(syncDelays(members, CLOCKS, undefined));
  });
});

describe("a catalog's clock", () => {
  it('counts from the moq epoch in its own timescale', () => {
    expect(wallOf({ wall: 0, timescale: 1_000_000 })).toBe(MOQ_EPOCH_UNIX_MILLIS);
    expect(wallOf({ wall: 2_500_000, timescale: 1_000_000 })).toBe(MOQ_EPOCH_UNIX_MILLIS + 2_500);
    expect(wallOf({ wall: 90_000, timescale: 90_000 })).toBe(MOQ_EPOCH_UNIX_MILLIS + 1_000);
  });
});
