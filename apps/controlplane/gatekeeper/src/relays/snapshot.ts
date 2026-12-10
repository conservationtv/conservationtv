import { z } from 'zod';

// Reading a moq-json snapshot track over a relay's HTTP `/fetch` route. The relay answers at once and streams the
// track's newest group, undelimited: the group's snapshot, then every merge patch (RFC 7396) written since the group
// opened, all in its first chunk, then one more patch about every second for as long as anything it counts moves. It
// never goes quiet, and at its 30-second deadline it cuts the body without a clean end. So the value is folded from
// what comes first, and read is stopped shortly after: one live patch more than the backlog is harmless, and waiting
// longer only gets the same value later.

/** How long after the first value the read stops: past the backlog, which arrives within milliseconds of it. */
export const SNAPSHOT_SETTLE_MS = 1_200;

const JsonSchema = z.json();
/** A JSON value, as a snapshot and its patches are. */
export type Json = z.output<typeof JsonSchema>;

/** A JSON object: what a merge patch merges into, member by member. */
type JsonObject = Record<string, Json>;

function isObject(value: Json | undefined): value is JsonObject {
  return value !== null && value !== undefined && !Array.isArray(value) && value instanceof Object;
}

/** RFC 7396: `patch` merged into `target`. A null member removes; a patch that is not an object replaces outright. */
export function mergePatch(target: Json | undefined, patch: Json): Json {
  if (!isObject(patch)) return patch;
  const merged: JsonObject = isObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key];
    else merged[key] = mergePatch(merged[key], value);
  }
  return merged;
}

/** Where a split is in the text: how deeply bracketed, and whether in a string, just past a backslash in it. */
interface Scan {
  depth: number;
  inString: boolean;
  escaped: boolean;
}

/** One character of a string: only its end matters, and an escaped quote is not its end. */
function scanString(scan: Scan, character: string | undefined): void {
  if (scan.escaped) scan.escaped = false;
  else if (character === '\\') scan.escaped = true;
  else if (character === '"') scan.inString = false;
}

/** One character: a string skipped whole, so a bracket inside one counts for nothing; outside them, brackets nest. */
function scanCharacter(scan: Scan, character: string | undefined): void {
  if (scan.inString) scanString(scan, character);
  else if (character === '"') scan.inString = true;
  else if (character === '{' || character === '[') scan.depth += 1;
  else if (character === '}' || character === ']') scan.depth -= 1;
}

/**
 * Splits text holding JSON objects and arrays one after another, with nothing between them but whitespace, into each
 * value as it completes: fed text in pieces, it keeps a value split across pieces until its end arrives.
 */
export function jsonValues(): (text: string) => Json[] {
  const scan: Scan = { depth: 0, inString: false, escaped: false };
  let pending = '';
  return text => {
    // A value starts where the depth leaves zero and ends where it comes back to it; one still open at the end of the
    // text is kept for the next.
    const values: Json[] = [];
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      // Whether this character starts a value, ends one, or neither.
      const outside = scan.depth === 0;
      scanCharacter(scan, text[index]);
      if (outside && scan.depth > 0) start = index;
      if (outside || scan.depth > 0) continue;
      values.push(parseValue(pending + text.slice(start, index + 1)));
      pending = '';
    }
    if (scan.depth > 0) pending += text.slice(start);
    return values;
  };
}

function parseValue(text: string): Json {
  return JsonSchema.parse(JSON.parse(text));
}

/** A timer that settles a read: `settled` resolves once it fires, unless it is cleared first. */
interface Settle {
  settled: Promise<'settled'>;
  clear(): void;
}

function settleAfter(ms: number): Settle {
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  const settled = new Promise<'settled'>(resolve => {
    timer = setTimeout(() => resolve('settled'), ms);
  });
  return { settled, clear: () => clearTimeout(timer) };
}

/**
 * The body's next text, or undefined once it ends or `settle` fires first. Until the first value there is no `settle`,
 * and the read waits as long as the caller lets it run.
 */
async function nextText(reader: ReadableStreamDefaultReader<string>, settle: Settle | undefined) {
  const read = reader.read();
  // A read the timer wins is left pending, and fails once the body is cancelled: that failure is expected.
  read.catch(() => undefined);
  const next = settle === undefined ? await read : await Promise.race([read, settle.settled]);
  return next === 'settled' || next.done ? undefined : next.value;
}

/** `values` folded onto `value`: the first value is the snapshot, each after it a patch. */
function fold(value: Json | undefined, values: Json[]): Json | undefined {
  return values.reduce<Json | undefined>(
    (folded, each) => (folded === undefined ? each : mergePatch(folded, each)),
    value
  );
}

/**
 * The value a snapshot track's body folds to: its first value, with every later one merged in as a patch, read until
 * `settleMs` after the first value arrives, the body ends, or reading it fails. A failure before any value is thrown;
 * after one, it is the relay cutting the body at its deadline, which ends it. The body is cancelled once read, and
 * the value is the caller's to validate: patches leave out what has not changed, so only the folded value is whole.
 */
export async function readSnapshot(
  body: ReadableStream<Uint8Array>,
  settleMs: number = SNAPSHOT_SETTLE_MS
): Promise<Json> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  const split = jsonValues();
  let value: Json | undefined = undefined;
  let settle: Settle | undefined = undefined;
  try {
    for (let text = await nextText(reader, settle); text !== undefined; text = await nextText(reader, settle)) {
      value = fold(value, split(text));
      if (settle === undefined && value !== undefined) settle = settleAfter(settleMs);
    }
  } catch (error) {
    // The relay cuts the body at its deadline without a clean end: after a value, that is the end.
    if (value === undefined) throw error;
  } finally {
    settle?.clear();
    await reader.cancel().catch(() => undefined);
  }
  if (value === undefined) throw new Error('The relay sent no snapshot');
  return value;
}
