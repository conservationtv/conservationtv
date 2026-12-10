import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  childrenOf,
  type Counters,
  type NodeTraffic,
  PrefixSchema,
  rate,
  staleShare,
  viewers
} from '../src/gateway/relay-traffic/counters.ts';

// The relay-traffic key's arithmetic: an organisation's `prefix.json` (moq-relay 0.22, `[stats] roots`), as each node
// mounts it beneath the organisation's root, read into each delivery's traffic, and the rates and viewers sampled from
// two readings of it.

const ROOT = 'staging/org-a';
/** An exposure's path, as the spec names it: its delivery's, with its trailing slash. */
const EXPOSURE = `${ROOT}/d1/`;

/** A node's view of the organisation, folded from its snapshot and patches, as the relay sends it. */
function view(prefix: z.input<typeof PrefixSchema>): NodeTraffic {
  return { root: ROOT, children: childrenOf(PrefixSchema.parse(prefix)) };
}

/** One delivery's counters, as one tier counts them: sent to viewers, and received from its publisher. */
const delivery = (sent: number, received: number, watching = 0) => ({
  publisher: { bytes: sent, broadcasts_started: watching + 2, broadcasts_ended: 2 },
  subscriber: { bytes: received }
});

describe("an organisation's prefix.json", () => {
  it('sums each delivery over the tiers it was counted in, sent as publisher and received as subscriber', () => {
    const children = childrenOf(
      PrefixSchema.parse({
        'staging/org-a': {
          publisher: { bytes: 300 },
          self: { publisher: {}, subscriber: {} },
          children: { d1: delivery(200, 100, 2), d2: { subscriber: { bytes: 5 } } }
        },
        '': { children: { d1: delivery(10, 0, 1) } }
      })
    );
    expect(children.get('d1')).toEqual({
      sent: { bytes: 210, frames: 0, broadcasts_started: 7, broadcasts_ended: 4, stale: { frames: 0 } },
      received: { bytes: 100, frames: 0, broadcasts_started: 0, broadcasts_ended: 0, stale: { frames: 0 } }
    });
    // A side never moved is zero.
    expect(children.get('d2')?.sent).toEqual({
      bytes: 0,
      frames: 0,
      broadcasts_started: 0,
      broadcasts_ended: 0,
      stale: { frames: 0 }
    });
  });
});

describe("a relay's own peering", () => {
  it("is never counted as a delivery's traffic or viewers: the cluster tier is relay-to-relay hops", () => {
    const children = childrenOf(
      PrefixSchema.parse({
        'staging/org-a': { children: { d1: delivery(200, 100, 2) } },
        cluster: { children: { d1: delivery(5_000, 5_000, 3) } }
      })
    );
    expect(children.get('d1')?.sent).toMatchObject({ bytes: 200, broadcasts_started: 4 });
    expect(children.get('d1')?.received).toMatchObject({ bytes: 100 });
    // A delivery only peered is not one of the node's.
    expect(childrenOf(PrefixSchema.parse({ cluster: { children: { d2: delivery(1, 1) } } })).has('d2')).toBe(false);
  });
});

describe('rates between two samples', () => {
  const counters = (...views: [string, NodeTraffic][]): Counters => new Map(views);

  it("gives each direction's bits a second, summed over the nodes with stats at both samples", () => {
    const before = counters(['a', view({ t: { children: { d1: delivery(1_000, 500) } } })]);
    const now = counters(
      ['a', view({ t: { children: { d1: delivery(3_000, 1_500, 2) } } })],
      // A node's first state gives no rate.
      ['b', view({ t: { children: { d1: delivery(9_999, 9_999) } } })]
    );
    expect(rate(now, before, 'sent', EXPOSURE, 2)).toBe(8_000);
    expect(rate(now, before, 'received', EXPOSURE, 2)).toBe(4_000);
    expect(viewers(now, EXPOSURE)).toBe(2);
  });

  it('counts a delivery new to a node from zero, and one the node no longer counts as nothing', () => {
    const before = counters(
      ['a', view({ t: { children: {} } })],
      ['b', view({ t: { children: { d1: delivery(50, 50) } } })]
    );
    const now = counters(
      ['a', view({ t: { children: { d1: delivery(400, 200) } } })],
      ['b', view({ t: { children: {} } })]
    );
    expect(rate(now, before, 'sent', EXPOSURE, 1)).toBe(3_200);
  });

  it('takes a count that went back as no rate this sample, from that node', () => {
    const before = counters(
      ['a', view({ t: { children: { d1: delivery(5_000, 5_000) } } })],
      ['b', view({ t: { children: { d1: delivery(100, 100) } } })]
    );
    // Node a's entry was dropped and made again; node b carried on.
    const restarted = counters(
      ['a', view({ t: { children: { d1: delivery(200, 200) } } })],
      ['b', view({ t: { children: { d1: delivery(300, 300) } } })]
    );
    expect(rate(restarted, before, 'received', EXPOSURE, 1)).toBe(1_600);
    // With no other node to go by, there is no rate at all, rather than a rate of zero.
    const onlyRestarted = counters(['a', view({ t: { children: { d1: delivery(200, 200) } } })]);
    expect(rate(onlyRestarted, before, 'sent', EXPOSURE, 1)).toBeUndefined();
  });

  it('reads nothing of a path beside the root its views are of', () => {
    const before = counters(['a', view({ t: { children: { d1: delivery(0, 0) } } })]);
    const now = counters(['a', view({ t: { children: { d1: delivery(800, 800, 1) } } })]);
    expect(rate(now, before, 'sent', 'staging/org-b/d1/', 1)).toBe(0);
    expect(viewers(now, 'staging/org-b/d1/')).toBe(0);
  });
});

describe('the share skipped for slow viewers', () => {
  const counters = (...views: [string, NodeTraffic][]): Counters => new Map(views);
  /** A delivery's egress, as one tier counts it: frames sent to viewers, and those skipped as they fell behind. */
  const egress = (frames: number, stale?: number) => ({
    publisher: stale === undefined ? { frames } : { frames, stale: { frames: stale, bytes: stale * 100 } }
  });

  it('is what was skipped of what the relays had for viewers, summed over the nodes at both samples', () => {
    const before = counters(
      ['a', view({ t: { children: { d1: egress(1_000, 10) } } })],
      ['b', view({ t: { children: { d1: egress(500) } } })]
    );
    const now = counters(
      // 90 sent and 10 skipped on a, 100 sent and none skipped on b (its `stale` left out while it is zero).
      ['a', view({ t: { children: { d1: egress(1_090, 20) } } })],
      ['b', view({ t: { children: { d1: egress(600) } } })],
      // A node's first state says nothing yet.
      ['c', view({ t: { children: { d1: egress(0, 9_999) } } })]
    );
    expect(staleShare(now, before, EXPOSURE)).toBeCloseTo(10 / 200);
  });

  it('is nothing at all while the relays had nothing for viewers', () => {
    const before = counters(['a', view({ t: { children: { d1: egress(1_000, 10) } } })]);
    expect(staleShare(before, before, EXPOSURE)).toBeUndefined();
    expect(staleShare(counters(['a', view({ t: { children: {} } })]), before, EXPOSURE)).toBeUndefined();
  });

  it('counts a delivery new to a node from zero', () => {
    const before = counters(['a', view({ t: { children: {} } })]);
    const now = counters(['a', view({ t: { children: { d1: egress(30, 10) } } })]);
    expect(staleShare(now, before, EXPOSURE)).toBe(0.25);
  });

  it('leaves out a node whose counts went back, and says nothing when it is the only one', () => {
    const before = counters(
      ['a', view({ t: { children: { d1: egress(5_000, 500) } } })],
      ['b', view({ t: { children: { d1: egress(100, 0) } } })]
    );
    const restarted = counters(
      ['a', view({ t: { children: { d1: egress(10, 900) } } })],
      ['b', view({ t: { children: { d1: egress(190, 10) } } })]
    );
    expect(staleShare(restarted, before, EXPOSURE)).toBe(0.1);
    // Frames went on, but the stale count went back: a fresh segment all the same.
    const staleReset = counters(['a', view({ t: { children: { d1: egress(6_000, 3) } } })]);
    expect(staleShare(staleReset, before, EXPOSURE)).toBeUndefined();
  });
});
