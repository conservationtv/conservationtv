import { z } from 'zod';

// What the relays' stats say of an organisation's deliveries, and the rates between two readings of them. Kept apart from
// following the stats over MoQ (follow.ts) and sampling them on a schedule (runtime.ts), so it can be checked on its own.

/**
 * What a node moved of a path, one way: `publisher` is what it sent (to viewers), `subscriber` what it received (from
 * publishers). Cumulative for as long as the node has been counting; the relay sends more counters, which are ignored,
 * and leaves out what has never moved, which is zero. `stale` is what it skipped rather than sent, because a
 * subscriber had fallen behind its live join's budget: disjoint from what it sent.
 */
const TrafficSchema = z.object({
  bytes: z.number().default(0),
  frames: z.number().default(0),
  broadcasts_started: z.number().default(0),
  broadcasts_ended: z.number().default(0),
  stale: z.object({ frames: z.number().default(0) }).default({ frames: 0 })
});
export type Traffic = z.output<typeof TrafficSchema>;

const SidesSchema = z.object({ publisher: TrafficSchema.optional(), subscriber: TrafficSchema.optional() });
type Sides = z.output<typeof SidesSchema>;

/** `prefix.json`: by stats tier (`""` the default), the prefix's rollup, its own broadcast and each direct child. */
export const PrefixSchema = z.record(
  z.string(),
  SidesSchema.extend({ self: SidesSchema.optional(), children: z.record(z.string(), SidesSchema).default({}) })
);
export type Prefix = z.output<typeof PrefixSchema>;

/** What a node moved of one child of the root, both ways, over every tier. */
export interface ChildTraffic {
  received: Traffic;
  sent: Traffic;
}

/** One node's latest view of the root: the root it is of, as the dialed path, and each child's traffic. */
export interface NodeTraffic {
  root: string;
  children: Map<string, ChildTraffic>;
}

/** Each node's latest view, by the relay and node it is from. */
export type Counters = Map<string, NodeTraffic>;

const zero = (): Traffic => ({ bytes: 0, frames: 0, broadcasts_started: 0, broadcasts_ended: 0, stale: { frames: 0 } });

function add(into: Traffic, side: Traffic | undefined): void {
  if (side === undefined) return;
  into.bytes += side.bytes;
  into.frames += side.frames;
  into.broadcasts_started += side.broadcasts_started;
  into.broadcasts_ended += side.broadcasts_ended;
  into.stale.frames += side.stale.frames;
}

/** One tier's count of a child added to its sum: what the node received is the subscriber side, what it sent the publisher. */
function addSides(traffic: ChildTraffic, sides: Sides): void {
  add(traffic.received, sides.subscriber);
  add(traffic.sent, sides.publisher);
}

/** The stats tier relays count their own peering under: relay-to-relay hops, neither an exposure's traffic nor viewers. */
export const CLUSTER_TIER = 'cluster';

/** Each child's traffic, summed over the tenants' tiers the relay counted it in: never the relays' own peering. */
export function childrenOf(prefix: Prefix): Map<string, ChildTraffic> {
  const children = new Map<string, ChildTraffic>();
  for (const [name, tier] of Object.entries(prefix)) {
    if (name === CLUSTER_TIER) continue;
    for (const [child, sides] of Object.entries(tier.children)) {
      const traffic = children.get(child) ?? { received: zero(), sent: zero() };
      addSides(traffic, sides);
      children.set(child, traffic);
    }
  }
  return children;
}

/**
 * The delivery a path is beneath as one of a node's children: the first segment of the path beneath the root the
 * node's view is of, or undefined when it is not beneath it.
 */
function childOf(prefix: string, root: string): string | undefined {
  const path = prefix.replace(/\/+$/, '');
  if (!path.startsWith(`${root}/`)) return undefined;
  return path.slice(root.length + 1).split('/')[0];
}

/** What a node's view says of the delivery a path (with or without its trailing slash) is beneath, if anything. */
function trafficOf(view: NodeTraffic, prefix: string): ChildTraffic | undefined {
  const child = childOf(prefix, view.root);
  return child === undefined ? undefined : view.children.get(child);
}

/** Which way traffic went: what the relays received of a delivery, and what they sent of it. */
export type Direction = keyof ChildTraffic;

/**
 * The bits moved between two of a node's counts of a delivery: from zero for one new to the node, nothing for one the
 * node no longer counts, and undefined for one whose count went back. A count going back means the relay dropped the
 * entry and made it again (a restart, or the delivery's view made anew), which starts a fresh segment: that sample says
 * nothing of the rate.
 */
function movedBits(now: Traffic | undefined, before: Traffic | undefined): number | undefined {
  if (now === undefined) return 0;
  const moved = now.bytes - (before?.bytes ?? 0);
  return moved < 0 ? undefined : moved * 8;
}

/**
 * Bits a second the delivery beneath `prefix` moved in `direction` between two samples, summed over the nodes that had
 * stats at both and whose counts did not go back: undefined when none did. A node's first state gives no rate.
 */
export function rate(
  snapshot: Counters,
  previous: Counters,
  direction: Direction,
  prefix: string,
  seconds: number
): number | undefined {
  let bits: number | undefined = undefined;
  for (const [node, view] of snapshot) {
    // Only a node with stats at both samples has moved since one, and only if its count of the delivery went on.
    const before = previous.get(node);
    const moved =
      before === undefined
        ? undefined
        : movedBits(trafficOf(view, prefix)?.[direction], trafficOf(before, prefix)?.[direction]);
    if (moved !== undefined) bits = (bits ?? 0) + moved;
  }
  return bits === undefined ? undefined : bits / seconds;
}

/**
 * How many sessions watch the delivery beneath `prefix`: on each node, the subscriptions it sends the delivery's
 * broadcasts to (started less ended), summed over nodes.
 */
export function viewers(snapshot: Counters, prefix: string): number {
  let total = 0;
  for (const view of snapshot.values()) {
    const sent = trafficOf(view, prefix)?.sent;
    if (sent !== undefined) total += Math.max(0, sent.broadcasts_started - sent.broadcasts_ended);
  }
  return total;
}

/**
 * Of the frames the delivery beneath `prefix` had for its viewers between two samples, the share the relays skipped
 * because the viewers could not take them in time: `Δstale.frames / (Δframes + Δstale.frames)` of what they sent,
 * summed over the nodes that had stats at both samples and whose counts did not go back. Undefined when none did, or
 * when they had nothing to send.
 */
export function staleShare(snapshot: Counters, previous: Counters, prefix: string): number | undefined {
  let sent = 0;
  let stale = 0;
  for (const [node, view] of snapshot) {
    const before = previous.get(node);
    if (before === undefined) continue;
    // A delivery new to the node counts from zero, and one it no longer counts moved nothing, as for rates.
    const now = trafficOf(view, prefix)?.sent;
    if (now === undefined) continue;
    const then = trafficOf(before, prefix)?.sent ?? zero();
    const frames = now.frames - then.frames;
    const skipped = now.stale.frames - then.stale.frames;
    // A count that went back is a fresh segment, which says nothing of this sample.
    if (frames < 0 || skipped < 0) continue;
    sent += frames;
    stale += skipped;
  }
  const offered = sent + stale;
  return offered > 0 ? stale / offered : undefined;
}
