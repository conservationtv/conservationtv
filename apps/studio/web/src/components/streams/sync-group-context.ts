import { createContext, use, useEffect, useId, useSyncExternalStore } from 'react';
import type { Player } from '@moq/watch';
import type { StoreFromStoreConfig } from '@xstate/store';

import {
  RECOMPUTE_MS,
  syncDelays,
  wallOf,
  type SyncClocks,
  type SyncMember
} from '@/components/streams/sync-group-delay';

// A grid of cameras that shows one moment: an optional layer around any players (`MoqPlayer`) that sets each one's
// delay so all of them are the same distance behind capture (sync-group-delay.ts). Each player inside a `<SyncGroup>`
// says, every `RECOMPUTE_MS`, where its broadcast's clock is (`sync.clock` in its catalog), when its media clock
// arrived and what delay it needs of its own; the group reckons a delay for each at most as often, and each player
// plays at its own. A player outside any group, or one whose broadcast advertises no clock, keeps `@moq/watch`'s own
// "auto" delay. The player knows nothing of the group: it asks for its delay (`useSyncGroupDelay`), and there is none
// outside one. The group itself is sync-group.tsx; its store and the players' side of it are here.

/** What a group knows: each member's latest word, the target it plays at, and each member's delay, by id. */
interface SyncGroupContext {
  members: Record<string, SyncMember>;
  target: number | undefined;
  delays: Record<string, number | undefined>;
}

interface SampledEvent {
  id: string;
  member: SyncMember;
}

interface LeftEvent {
  id: string;
}

interface RecomputedEvent {
  clocks: SyncClocks;
}

const EMPTY: SyncGroupContext = { members: {}, target: undefined, delays: {} };

/** A group's store: members say where they are, leave, and the group reckons its delays again. */
export const syncGroupStoreConfig = {
  context: EMPTY,
  on: {
    /** A member's latest word: it joins with its first. */
    sampled: (context: SyncGroupContext, event: SampledEvent): SyncGroupContext => ({
      ...context,
      members: { ...context.members, [event.id]: event.member }
    }),
    /** A member's player stopped, or it left the group: it counts for nothing from now. */
    left: (context: SyncGroupContext, event: LeftEvent): SyncGroupContext => {
      const { [event.id]: _member, ...members } = context.members;
      const { [event.id]: _delay, ...delays } = context.delays;
      return { ...context, members, delays };
    },
    /** The delays reckoned again, from the target the group had. */
    recomputed: (context: SyncGroupContext, event: RecomputedEvent): SyncGroupContext => ({
      ...context,
      ...syncDelays(context.members, event.clocks, context.target)
    })
  }
};

export type SyncGroupStore = StoreFromStoreConfig<typeof syncGroupStoreConfig>;

export const SyncGroupStoreContext = createContext<SyncGroupStore | undefined>(undefined);

/** Nothing to follow outside a group. */
function subscribeToNothing(): () => void {
  return () => undefined;
}

/**
 * The delay the player is to play at, in milliseconds, within a `<SyncGroup>`: none ("auto") outside one, before the
 * group has reckoned it, or while the player's broadcast has no clock or it needs more than the group allows. Inside
 * one it says, every `RECOMPUTE_MS` for as long as `player` runs, where the player is for the group to reckon from.
 */
export function useSyncGroupDelay(player: Player | undefined): number | undefined {
  const store = use(SyncGroupStoreContext);
  const id = useId();
  const delay = useSyncExternalStore(
    notify => {
      if (store === undefined) return subscribeToNothing();
      const subscription = store.subscribe(() => notify());
      return () => subscription.unsubscribe();
    },
    () => store?.getSnapshot().context.delays[id]
  );
  useEffect(() => {
    if (store === undefined || player === undefined) return;
    // The delay "auto" resolves to while the group sets none: what the player needs of its own.
    let need = player.sync.out.delay.peek().asMillis();
    const sample = () => {
      if (store.getSnapshot().context.delays[id] === undefined) need = player.sync.out.delay.peek().asMillis();
      store.trigger.sampled({ id, member: memberOf(player, need) });
    };
    sample();
    const timer = window.setInterval(sample, RECOMPUTE_MS);
    return () => {
      window.clearInterval(timer);
      store.trigger.left({ id });
    };
  }, [store, player, id]);
  return delay;
}

/**
 * Where a player is, for its group: its broadcast's clock, if its catalog has one, and its media clock's arrival on
 * the page's clock, from the media time it plays now and the delay it plays at (`@moq/clock` is `performance.now()`).
 */
function memberOf(player: Player, need: number): SyncMember {
  const clock = player.broadcast.out.catalog.peek()?.sync?.clock;
  const position = player.sync.now();
  const delay = player.sync.out.delay.peek().asMillis();
  const reference = position === undefined ? undefined : performance.now() - position.asMillis() - delay;
  return { wall: clock === undefined ? undefined : wallOf(clock), reference, need };
}
