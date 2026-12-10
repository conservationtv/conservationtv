import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { jsonValues, mergePatch, readSnapshot } from '../src/relays/snapshot.ts';
import { totalBytes } from '../src/relays/traffic.ts';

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

describe('totalBytes', () => {
  it("sums every tier's received and sent bytes", () => {
    const totals = {
      '': { subscriber: { bytes: 10 } },
      cluster: { publisher: { bytes: 1 }, subscriber: { bytes: 2 } },
      'test/app-a': { publisher: { bytes: 100 } }
    };
    expect(totalBytes(totals)).toBe(113);
  });
});
