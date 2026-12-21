import { sh } from './boat.ts';
import type { LabState } from './state.ts';

// What the sink saw (sinkmon.py), read back and judged: the platform's view of the programme.

/** The programme path at the sink gained or lost its publisher. */
export interface PublisherEvent {
  t: number;
  ev: 'pub';
  ready: boolean;
}

/** The monitor's own reader of the programme started or stopped. */
export interface ReaderEvent {
  t: number;
  ev: 'reader';
  up: boolean;
  code?: number;
  err?: string;
  error?: string;
}

/** A half-second window of frames: how many, the longest gap, and the share of pixels that changed (quarters, whole). */
export interface WindowEvent {
  t: number;
  ev: 'w';
  n: number;
  gap: number;
  q: number[];
  d: number;
}

export type SinkEvent = PublisherEvent | ReaderEvent | WindowEvent;

/** A quarter (or the whole picture) in which fewer than this share of pixels change from frame to frame is standing still. */
export const STILL = Number(process.env.HALAB_STILL ?? 0.015);
/** How long everything must look right before the programme counts as recovered. */
export const SETTLED_SECONDS = 10;

const SLICE_SECONDS = 120;

/** The sink's events from `since` (ms) to now, read in slices so no one answer is large. */
export async function readSink(state: LabState, since: number, until = Date.now()): Promise<SinkEvent[]> {
  const sink = state.vms.sink!;
  const events: SinkEvent[] = [];
  for (let from = since / 1000; from < until / 1000; from += SLICE_SECONDS) {
    const to = Math.min(from + SLICE_SECONDS, until / 1000);
    const ran = await sh(
      sink,
      `python3 -c 'import sys,json
a,b=float(sys.argv[1]),float(sys.argv[2])
for l in open("/var/lib/halab/sink.jsonl"):
  try: t=json.loads(l)["t"]
  except Exception: continue
  if a<=t<b: sys.stdout.write(l)' ${from} ${to}`,
      { timeoutSeconds: 60 }
    );
    for (const line of ran.stdout.split('\n')) {
      if (!line) continue;
      // SAFETY: sink.jsonl is written by sinkmon.py alone, one of these events as JSON per line.
      events.push(JSON.parse(line) as SinkEvent);
    }
  }
  return events;
}

export interface Moment {
  t: number;
  /** Frames arrived in the half second before `t`. */
  flowing: boolean;
  publisher: boolean;
  /** The whole picture is standing still: the renderer's offline segment, or a frozen programme. */
  still: boolean;
  /** Which quarters (cameras' cells) are standing still. */
  frozen: boolean[];
  gap: number;
}

/** The window if it is within 750 ms of `t` (ms), so a moment is judged by frames from about then. */
function near(w: WindowEvent | undefined, t: number): WindowEvent | undefined {
  return w && Math.abs(w.t * 1000 - t) <= 750 ? w : undefined;
}

// Frames are flowing if the window has any and no gap of a second. Only then is the picture judged: without frames
// nothing counts as still or frozen. With no window at all the gap reads as zero.
function momentAt(t: number, publisher: boolean, w: WindowEvent | undefined): Moment {
  const flowing = w !== undefined && w.n > 0 && w.gap < 1;
  return {
    t,
    flowing,
    publisher,
    still: flowing ? w.d < STILL : false,
    frozen: flowing ? w.q.map(v => v < STILL) : [false, false, false, false],
    gap: w?.gap ?? 0
  };
}

/** Which moments `flag` holds for in a run of two or more: one on its own is dropped. */
function runs(out: Moment[], flag: (m: Moment) => boolean): boolean[] {
  return out.map(
    // A flagged moment counts if the one before it or the one after it (where there is one) is flagged too.
    (m, i) => flag(m) && ((i > 0 && flag(out[i - 1]!)) || (i + 1 < out.length && flag(out[i + 1]!)))
  );
}

/** The sink's events as one moment per half second: what a viewer was seeing. */
export function moments(events: SinkEvent[], from: number, to: number): Moment[] {
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const windows = sorted.filter(e => e.ev === 'w');
  const pubs = sorted.filter(e => e.ev === 'pub');
  let publisher = false;
  // Whether the publisher was on before `from`: the latest `pub` event up to then.
  for (const e of pubs) if (e.t * 1000 <= from) publisher = e.ready;
  const out: Moment[] = [];
  let wi = 0;
  let pi = 0;
  for (let t = from; t <= to; t += 500) {
    // Each half second: take the `pub` events up to it, skip the windows more than 750 ms before it, and judge the
    // moment by the window then at hand, if it is near enough.
    while (pi < pubs.length && pubs[pi]!.t * 1000 <= t) publisher = pubs[pi++]!.ready;
    while (wi < windows.length && windows[wi]!.t * 1000 < t - 750) wi++;
    out.push(momentAt(t, publisher, near(windows[wi], t)));
  }
  // A still quarter for a single half second is noise (a cut in the test picture, a skipped frame): only runs of two
  // or more count.
  const still = runs(out, m => m.still);
  const frozen = [0, 1, 2, 3].map(q => runs(out, m => m.frozen[q]!));
  return out.map((m, i) => ({ ...m, still: still[i]!, frozen: frozen.map(f => f[i]!) }));
}

function good(m: Moment): boolean {
  return m.publisher && m.flowing && !m.still && m.frozen.every(f => !f);
}

export interface Impact {
  /** Seconds after the fault the programme first looked wrong, or null if it never did. */
  firstBadAfter: number | null;
  /** Seconds after the fault everything looked right again and stayed so for SETTLED_SECONDS; null if it never did. */
  recoveredAfter: number | null;
  /** Seconds the sink got no frames at all (the forward was down). */
  noFramesSeconds: number;
  /** Seconds the whole picture stood still while frames arrived (an offline segment, or a stuck renderer). */
  stillSeconds: number;
  /** Seconds each camera's cell stood still (frozen, or an offline card) while the picture otherwise moved. */
  frozenSeconds: number[];
  /** Seconds the programme path at the sink had no publisher. */
  noPublisherSeconds: number;
}

/** What `impact` adds up over a trial's moments: when it first and last looked wrong (ms), and seconds of each kind. */
interface Tally {
  firstBad: number | null;
  lastBad: number | null;
  noFrames: number;
  still: number;
  noPublisher: number;
  frozen: number[];
}

/** Adds up the moments, each standing for half a second. */
function tally(ms: Moment[]): Tally {
  const step = 0.5;
  const sum: Tally = { firstBad: null, lastBad: null, noFrames: 0, still: 0, noPublisher: 0, frozen: [0, 0, 0, 0] };
  for (const m of ms) {
    // A moment that isn't good moves the bad span's ends. Each kind of fault is counted on its own; a cell counts as
    // frozen only while the whole picture isn't still.
    if (!good(m)) {
      if (sum.firstBad === null) sum.firstBad = m.t;
      sum.lastBad = m.t;
    }
    if (!m.flowing) sum.noFrames += step;
    if (!m.publisher) sum.noPublisher += step;
    if (m.still) sum.still += step;
    else m.frozen.forEach((f, i) => (sum.frozen[i]! += f ? step : 0));
  }
  return sum;
}

/** Seconds from `t0` to the end of the last bad moment: 0 if none was bad, null if the settled stretch isn't in yet. */
function recoveredAfter(sum: Tally, t0: number, end: number): number | null {
  if (sum.firstBad === null) return 0;
  if (sum.lastBad !== null && end - sum.lastBad >= (SETTLED_SECONDS - 2) * 1000) return (sum.lastBad + 500 - t0) / 1000;
  return null;
}

/** How the programme fared from the fault at `t0` to `end`. */
export function impact(events: SinkEvent[], t0: number, end: number): Impact {
  // The last second and a half may not have reached the log yet.
  end -= 1500;
  const sum = tally(moments(events, t0, end));
  return {
    firstBadAfter: sum.firstBad === null ? null : (sum.firstBad - t0) / 1000,
    recoveredAfter: recoveredAfter(sum, t0, end),
    noFramesSeconds: sum.noFrames,
    stillSeconds: sum.still,
    frozenSeconds: sum.frozen,
    noPublisherSeconds: sum.noPublisher
  };
}

export interface Steady {
  ok: boolean;
  why: string[];
  last?: Moment;
}

/** Whether the programme has looked right for the last `seconds`. */
export async function steady(state: LabState, seconds = SETTLED_SECONDS): Promise<Steady> {
  const now = Date.now();
  const events = await readSink(state, now - (seconds + 30) * 1000, now);
  const ms = moments(events, now - seconds * 1000, now - 1000);
  const why = new Set<string>();
  for (const m of ms) {
    if (!m.publisher) why.add('no publisher');
    if (!m.flowing) why.add('no frames');
    if (m.still) why.add('picture still');
    m.frozen.forEach((f, i) => f && !m.still && why.add(`cell ${i + 1} still`));
  }
  return { ok: why.size === 0, why: [...why], last: ms.at(-1) };
}
