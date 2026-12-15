import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { jsonValues, mergePatch, readSnapshot } from '../src/relays/snapshot.ts';
import { rootSample, rootViewOf, tierSamples, TotalsSchema, totalBytes } from '../src/relays/traffic.ts';

const encoder = new TextEncoder();

/** A body that sends `chunks` (each after `gapMs`), then ends, stays open, or fails as the relay's 30 s deadline does. */
function body(chunks: string[], end: 'close' | 'hang' | 'fail', gapMs = 0): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Each chunk in turn, then the ending asked for.
      if (index < chunks.length) {
        if (index > 0 && gapMs > 0) await new Promise(resolve => setTimeout(resolve, gapMs));
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
        return;
      }
      if (end === 'close') controller.close();
      if (end === 'fail') controller.error(new TypeError('terminated'));
      if (end === 'hang') await new Promise(() => undefined);
    }
  });
}

describe('mergePatch', () => {
  it('merges members, removes nulls and replaces non-objects, as RFC 7396 does', () => {
    expect(mergePatch({ a: 1, b: { c: 2, d: 3 }, e: [1] }, { a: 2, b: { c: null, f: 4 }, e: [2], g: 'x' })).toEqual({
      a: 2,
      b: { d: 3, f: 4 },
      e: [2],
      g: 'x'
    });
    expect(mergePatch({ a: 1 }, [1, 2])).toEqual([1, 2]);
    expect(mergePatch(undefined, { a: { b: 1 } })).toEqual({ a: { b: 1 } });
  });
});

describe('jsonValues', () => {
  it('splits concatenated values, across pieces and around brackets inside strings', () => {
    const split = jsonValues();
    expect(split('{"a":1}{"b":"}{\\"')).toEqual([{ a: 1 }]);
    expect(split('"} ')).toEqual([{ b: '}{"' }]);
    expect(split('\n[1,{"c":[2]}]{"d":')).toEqual([[1, { c: [2] }]]);
    expect(split('null}')).toEqual([{ d: null }]);
  });
});

describe('readSnapshot', () => {
  it('folds the snapshot and its patches when the body ends', async () => {
    const value = await readSnapshot(
      body(['{"t":{"publisher":{"bytes":1}}}{"t":{"publisher', '":{"bytes":5}}}'], 'close')
    );
    expect(value).toEqual({ t: { publisher: { bytes: 5 } } });
  });

  it('stops once the first value has settled, though the relay keeps sending patches', async () => {
    const started = Date.now();
    const chunks = ['{"n":0}{"n":1}', ...Array.from({ length: 20 }, (_, index) => `{"n":${index + 2}}`)];
    const value = await readSnapshot(body(chunks, 'hang', 100), 250);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(z.object({ n: z.number() }).parse(value).n).toBeLessThan(10);
  });

  it('takes a failed read after a value as the end of the body', async () => {
    expect(await readSnapshot(body(['{"a":1}', '{"a":2}'], 'fail'))).toEqual({ a: 2 });
  });

  it('throws when the body fails or ends before any value', async () => {
    await expect(readSnapshot(body([], 'fail'))).rejects.toThrow('terminated');
    await expect(readSnapshot(body([' '], 'close'))).rejects.toThrow('no snapshot');
  });
});

describe('totals', () => {
  // As the relay sends them: counters that never moved are left out, and more are sent than are read.
  const totals = TotalsSchema.parse({
    '': { subscriber: { bytes: 10 }, sessions: { requests: 14 } },
    cluster: { publisher: { bytes: 1 }, subscriber: { bytes: 2 } },
    'test/app-a': {
      publisher: { bytes: 100, broadcasts_started: 3, broadcasts_ended: 1, frames: 9 },
      subscriber: { bytes: 40 },
      sessions: {
        sessions_started: 4,
        sessions_ended: 1,
        wire_tx: 130,
        wire_rx: 55,
        wire_lost: 7,
        cwnd_blocked_us: 259,
        credit_stalls: 2,
        pacing_blocked_us: 1_250,
        // By reason, each left out while it is zero.
        sessions_refused: { forbidden: 3, expired: 1, refused: 0 }
      }
    }
  });

  /** A tier's operational counters, none of which moved. */
  const calm = { creditStalls: 0, pacingBlockedUs: 0, wireLost: 0, sessionsRefused: {} };

  it("sums every tier's received and sent bytes, the relays' own links too", () => {
    expect(totalBytes(tierSamples(totals))).toBe(153);
  });

  it("reads each tier's payload, wire bytes and open sessions, publisher as sent and subscriber as received", () => {
    expect(tierSamples(totals)).toEqual([
      { tier: '', bytesReceived: 10, bytesSent: 0, wireReceived: 0, wireSent: 0, sessions: 0, ...calm },
      { tier: 'cluster', bytesReceived: 2, bytesSent: 1, wireReceived: 0, wireSent: 0, sessions: 0, ...calm },
      {
        tier: 'test/app-a',
        bytesReceived: 40,
        bytesSent: 100,
        wireReceived: 55,
        wireSent: 130,
        sessions: 3,
        creditStalls: 2,
        pacingBlockedUs: 1_250,
        wireLost: 7,
        sessionsRefused: { forbidden: 3, expired: 1 }
      }
    ]);
  });

  it("sums a root's view over its tiers, with its viewers: the broadcasts it sends, started less ended", () => {
    expect(rootSample('test/app-a/d1', totals)).toEqual({
      path: 'test/app-a/d1',
      bytesReceived: 52,
      bytesSent: 101,
      viewers: 2
    });
  });

  it("names a root's view of a node's stats with the root's slashes escaped, then percent-encoded", () => {
    expect(rootViewOf('test/app-a/d1', 'relay-1')).toBe('.stats/root/test%5C%2Fapp-a%5C%2Fd1/node/relay-1');
  });
});
