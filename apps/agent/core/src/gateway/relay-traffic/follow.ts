import { getLogger } from '@logtape/logtape';
import * as Json from '@moq/json';
import * as Moq from '@moq/net';
import { z } from 'zod';

const logger = getLogger(['agent', 'relay-traffic']);

// Following the relays' traffic stats over MoQ (moq-relay 0.22). With `[stats] roots` on, a relay mounts the stats of
// the root a session is scoped to, read-only, at `<root>/.stats`: each node serving the root announces its view there
// as a broadcast, `.stats/node/<node>`, relative to the session. The view's `prefix.json` track, asked for by name, is
// the root's traffic by stats tier, each with its direct children: one entry per path segment beneath the root, which
// for an organisation's root is one per delivery. It is a moq-json snapshot track, a full value then merge patches,
// which `Json.Snapshot.Consumer` folds. Every node's are followed into one set of counters, kept by the relay and node
// they are from, which the runtime samples (runtime.ts). Nothing here knows about exposures or rates.

/** Where a relay mounts the stats of the session's root, relative to it. */
const STATS = '.stats';

/** A root's traffic, with its direct children's: the empty broadcast prefix of the root's view. */
const PREFIX_TRACK = 'prefix.json';

/** How long to wait before following a node's stats again, after its subscription failed or ended. */
const RESUBSCRIBE_MS = 1_000;

/**
 * What a node moved of a path, one way: `publisher` is what it sent (to viewers), `subscriber` what it received (from
 * publishers). Cumulative for as long as the node has been counting; the relay sends more counters, which are ignored,
 * and leaves out what has never moved, which is zero.
 */
const TrafficSchema = z.object({
  bytes: z.number().default(0),
  broadcasts_started: z.number().default(0),
  broadcasts_ended: z.number().default(0)
});
export type Traffic = z.output<typeof TrafficSchema>;

const SidesSchema = z.object({ publisher: TrafficSchema.optional(), subscriber: TrafficSchema.optional() });
type Sides = z.output<typeof SidesSchema>;

/** `prefix.json`: by stats tier (`""` the default), the prefix's rollup, its own broadcast and each direct child. */
const PrefixSchema = z.record(
  z.string(),
  SidesSchema.extend({ self: SidesSchema.optional(), children: z.record(z.string(), SidesSchema).default({}) })
);
type Prefix = z.output<typeof PrefixSchema>;

/** What a node moved of one child of the root, both ways, over every tier. */
export interface ChildTraffic {
  received: Traffic;
  sent: Traffic;
}

/** One node's latest view of the root: the root it is of, as the dialed path, and each child's traffic. */
export interface NodeTraffic {
  root: Moq.Path.Valid;
  children: Map<string, ChildTraffic>;
}

/** Each node's latest view, by the relay and node it is from. */
export type Counters = Map<string, NodeTraffic>;

const zero = (): Traffic => ({ bytes: 0, broadcasts_started: 0, broadcasts_ended: 0 });

function add(into: Traffic, side: Traffic | undefined): void {
  if (side === undefined) return;
  into.bytes += side.bytes;
  into.broadcasts_started += side.broadcasts_started;
  into.broadcasts_ended += side.broadcasts_ended;
}

/** One tier's count of a child added to its sum: what the node received is the subscriber side, what it sent the publisher. */
function addSides(traffic: ChildTraffic, sides: Sides): void {
  add(traffic.received, sides.subscriber);
  add(traffic.sent, sides.publisher);
}

/** Each child's traffic, summed over the tiers the relay counted it in. */
function childrenOf(prefix: Prefix): Map<string, ChildTraffic> {
  const children = new Map<string, ChildTraffic>();
  for (const tier of Object.values(prefix)) {
    for (const [child, sides] of Object.entries(tier.children)) {
      const traffic = children.get(child) ?? { received: zero(), sent: zero() };
      addSides(traffic, sides);
      children.set(child, traffic);
    }
  }
  return children;
}

/**
 * Follow the stats at `url` into `counters`: every node's view of the dialed root, announced beneath its stats mount,
 * until stopped. A node's counters are kept by the relay it is on and its path, so two sources following one node write
 * the same counters; a node no longer followed, withdrawn or with its source stopped, leaves them.
 */
export function followStats(url: string, counters: Counters): () => void {
  const effect = new Moq.Signals.Effect();
  const consumed = new Moq.Origin.Producer();
  const dialed = new URL(url);
  const connection = new Moq.Connection({ url: dialed, consume: consumed });
  const relay = dialed.host;
  const root = Moq.Path.from(decodeURIComponent(dialed.pathname).replace(/^\/+|\/+$/g, ''));
  effect.cleanup(() => {
    connection.close();
    consumed.close();
  });
  effect.spawn(async () => {
    // Follow each node's view while it is announced, stopping every one when this source is stopped.
    const announced = consumed.announced(Moq.Path.from(STATS), { hidden: true });
    effect.cleanup(() => announced.close());
    const followed = new Map<string, () => void>();
    effect.cleanup(() => {
      for (const stop of followed.values()) stop();
    });
    for (let update = await effect.race([announced.next()]); update; update = await effect.race([announced.next()])) {
      // Each node's view, followed while it is announced; anything else beneath the mount is not a node's.
      if (!/^\.stats\/node\/[^/]+$/.test(update.prefix)) continue;
      const node = `${relay}/${root}/${update.prefix}`;
      followed.get(node)?.();
      followed.delete(node);
      if (update.kind === 'present') followed.set(node, followNode(consumed, update.prefix, root, node, counters));
    }
  });
  return () => effect.close();
}

/**
 * Follow one node's view: its `prefix.json` into `counters`, for as long as the node announces it, across a restarted
 * node's new identity. Stopped, it takes the node's counters with it, unless another follower of the node (a renewed
 * token's) has written them since.
 */
function followNode(
  consumed: Moq.Origin.Producer,
  path: Moq.Path.Valid,
  root: Moq.Path.Valid,
  node: string,
  counters: Counters
): () => void {
  const effect = new Moq.Signals.Effect();
  const following = consumed.follow(path);
  let mine: NodeTraffic | undefined = undefined;
  effect.cleanup(() => {
    following.close();
    if (mine !== undefined && counters.get(node) === mine) counters.delete(node);
  });
  effect.run(each => {
    const active = each.get(following.active);
    if (active === undefined) return;
    each.spawn(async () => {
      for (;;) {
        await readPrefix(each, active, children => {
          mine = { root, children };
          counters.set(node, mine);
        });
        const waited = await each.race([new Promise<true>(resolve => setTimeout(() => resolve(true), RESUBSCRIBE_MS))]);
        if (waited === undefined) return;
      }
    });
  });
  return () => effect.close();
}

/** Reads one subscription to a node's `prefix.json`: each state the snapshots and patches fold to, newest last. */
async function readPrefix(
  following: Moq.Signals.Effect,
  broadcast: Moq.Broadcast.Consumer,
  onChildren: (children: Map<string, ChildTraffic>) => void
): Promise<void> {
  const snapshots = new Json.Snapshot.Consumer({ track: broadcast.track(PREFIX_TRACK), schema: PrefixSchema });
  try {
    for (
      let state = await following.race([snapshots.next()]);
      state;
      state = await following.race([snapshots.next()])
    ) {
      onChildren(childrenOf(state.value));
    }
  } catch (error) {
    logger.debug('A relay stats subscription ended: {error}', { error });
  } finally {
    snapshots.close();
  }
}
