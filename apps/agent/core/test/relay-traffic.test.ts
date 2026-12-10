import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  childrenOf,
  type Counters,
  type NodeTraffic,
  PrefixSchema,
  rate,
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
      sent: { bytes: 210, broadcasts_started: 7, broadcasts_ended: 4 },
      received: { bytes: 100, broadcasts_started: 0, broadcasts_ended: 0 }
    });
    // A side never moved is zero.
    expect(children.get('d2')?.sent).toEqual({ bytes: 0, broadcasts_started: 0, broadcasts_ended: 0 });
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
