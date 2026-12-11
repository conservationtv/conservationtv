// The arithmetic of a sync group (sync-group.tsx): the delay each player in a grid of cameras plays at, so every one
// shows the same moment of capture. Plain numbers in milliseconds, with nothing of React or the player in it.
//
// Each member's broadcast says where its media clock is in wall time (the catalog's `sync.clock`), and its player
// where its media clock was when its earliest frame arrived (`reference`, on the page's monotonic clock), so how far
// behind capture its frames arrive is
//
//   behind_i = now − wall_i − (perfNow − reference_i)
//
// Each needs to be `need_i` behind its own arrival to ride out its jitter (what `@moq/watch`'s "auto" resolved to for
// it), so the group plays `target` behind capture, the most any of them needs, and each member that much less what
// its own path already costs:
//
//   target  = min(MAX_TARGET_MS, max_i(behind_i + need_i))
//   delay_i = max(0, target − behind_i)
//
// The target moves only by more than `TARGET_HYSTERESIS_MS`, so the group does not chase jitter. It is capped, so one
// member on a terrible link falls out of the group (back to "auto") rather than dragging the rest behind it. A member
// whose broadcast has no clock, or whose player has not started, is left on "auto" and counts for nothing.

/** The most a group plays behind capture: a member that needs more falls out rather than dragging the rest. */
export const MAX_TARGET_MS = 2_000;
/** How much the target must change by before the group follows it. */
export const TARGET_HYSTERESIS_MS = 50;
/** How often a group looks again, at most. */
export const RECOMPUTE_MS = 1_000;

/** The moq epoch (2020-01-01T00:00:00Z) in Unix milliseconds, which a catalog clock counts from (`@moq/hang`). */
export const MOQ_EPOCH_UNIX_MILLIS = 1_577_836_800_000;

/** A catalog's `sync.clock`: the wall-clock time of media time zero, in `timescale` units since the moq epoch. */
export interface CatalogClock {
  wall: number;
  timescale: number;
}

/** The Unix milliseconds of a broadcast's media time zero, from its catalog clock. */
export function wallOf(clock: CatalogClock): number {
  return MOQ_EPOCH_UNIX_MILLIS + (clock.wall * 1000) / clock.timescale;
}

/** What a member says of its player. */
export interface SyncMember {
  /** The Unix milliseconds of its media time zero (`wallOf`); none when its broadcast advertises no clock. */
  wall: number | undefined;
  /**
   * The page's monotonic clock (`performance.now()`) less media time, as its earliest frame arrived: its media clock's
   * arrival; none until it plays.
   */
  reference: number | undefined;
  /** How far behind its own arrival it must play to ride out its jitter: what "auto" resolved to for it. */
  need: number;
}

/** The two clocks a group is reckoned at: the wall clock (`Date.now()`) and the page's (`performance.now()`). */
export interface SyncClocks {
  now: number;
  perfNow: number;
}

/** How far behind capture a member's frames arrive; none for a member without a clock, or not yet playing. */
export function behindOf(member: SyncMember, clocks: SyncClocks): number | undefined {
  const { wall, reference } = member;
  if (wall === undefined || reference === undefined) return undefined;
  return clocks.now - wall - (clocks.perfNow - reference);
}

/**
 * How far behind capture the group plays: the most any member with a clock needs, capped at `MAX_TARGET_MS`, and kept
 * at `previous` unless it moved by more than `TARGET_HYSTERESIS_MS`. None while no member has a clock.
 */
export function targetOf(
  members: readonly SyncMember[],
  clocks: SyncClocks,
  previous: number | undefined
): number | undefined {
  const wanted = members.flatMap(member => {
    const behind = behindOf(member, clocks);
    return behind === undefined ? [] : [behind + member.need];
  });
  if (wanted.length === 0) return undefined;
  const target = Math.min(MAX_TARGET_MS, Math.max(...wanted));
  if (previous !== undefined && Math.abs(target - previous) <= TARGET_HYSTERESIS_MS) return previous;
  return target;
}

/**
 * The delay a member plays at for the group's `target`, in whole milliseconds; none ("auto") without a target, for a
 * member without a clock or not yet playing, and for one that needs more than the target allows (beyond the
 * hysteresis), which falls out of the group.
 */
export function delayOf(member: SyncMember, clocks: SyncClocks, target: number | undefined): number | undefined {
  const behind = behindOf(member, clocks);
  if (target === undefined || behind === undefined) return undefined;
  if (behind + member.need > target + TARGET_HYSTERESIS_MS) return undefined;
  return Math.round(Math.max(0, target - behind));
}

/** What a group plays at: its target, and each member's delay by its id. */
export interface SyncDelays {
  target: number | undefined;
  delays: Record<string, number | undefined>;
}

/** The group's target and every member's delay, reckoned at `clocks`, from the target it had (`previous`). */
export function syncDelays(
  members: Readonly<Record<string, SyncMember>>,
  clocks: SyncClocks,
  previous: number | undefined
): SyncDelays {
  const target = targetOf(Object.values(members), clocks, previous);
  const delays = Object.fromEntries(
    Object.entries(members).map(([id, member]) => [id, delayOf(member, clocks, target)])
  );
  return { target, delays };
}
