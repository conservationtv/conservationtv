import type { PreviousOpinion } from '@conservationtv/health';
import { type HeldContext, type KeptOpinion, Reporter } from './judge.ts';
import { KEPT_MS, type WindowPoint } from './windows.ts';

// What a reporter's object (src/health/reporter-host.ts) stores of what it judges from, so it outlives the object's
// memory: the runtime discards that whenever the object has been idle a few seconds, between nearly every two batches.
// Storage bills a row for every row written and every one deleted, so each batch's points are one row, kept until the
// newest of them is `KEPT_MS` old, and the reporter's opinions and contexts are one more, written once a batch. A batch
// costs three rows written however many points and subjects it has: its own, the one it outlives, and the reporter's.
// A row holds at most `POINTS_PER_ROW` points, well inside the 2 MB a row may be: what is hydrated from Postgres, the
// whole window at once, takes several.

/** The most points one row holds: about 300 bytes each as JSON. */
const POINTS_PER_ROW = 2_000;

/** A value the object's SQL storage holds. */
type SqlValue = ArrayBuffer | string | number | null;

/** The object's SQL storage, as stored here. Declared rather than taken from the Workers runtime's types. */
export interface SqlStore {
  exec<Row extends Record<string, SqlValue>>(query: string, ...bindings: unknown[]): SqlRows<Row>;
}

/** What a query gives back, as read here: every row at once. */
interface SqlRows<Row> {
  toArray(): Row[];
}

/** A point as stored, its time in milliseconds since the epoch. */
interface StoredPoint extends Omit<WindowPoint, 'observedAt'> {
  observedAt: number;
}

/** A kept opinion as stored, its time as text. */
interface StoredOpinion extends Omit<KeptOpinion, 'previous'> {
  previous: Omit<PreviousOpinion, 'observedAt'> & Record<'observedAt', string>;
}

interface BatchRow extends Record<string, SqlValue> {
  points: string;
}

interface ReporterRow extends Record<string, SqlValue> {
  opinions: string;
  contexts: string;
}

/** Make the tables, once per object. */
export function createReporterTables(sql: SqlStore): void {
  sql.exec(
    'create table if not exists batch (id integer primary key, newest_at integer not null, points text not null)'
  );
  sql.exec(`create table if not exists reporter (
    id integer primary key check (id = 1),
    opinions text not null,
    contexts text not null
  )`);
}

/** Store a batch's points, as one row, or as several when there are more than one holds. */
export function keepBatch(sql: SqlStore, points: readonly WindowPoint[]): void {
  for (let from = 0; from < points.length; from += POINTS_PER_ROW) {
    const stored: StoredPoint[] = points
      .slice(from, from + POINTS_PER_ROW)
      .map(point => ({ ...point, observedAt: point.observedAt.getTime() }));
    const newest = stored.reduce((newest, point) => Math.max(newest, point.observedAt), 0);
    sql.exec('insert into batch (newest_at, points) values (?, ?)', newest, JSON.stringify(stored));
  }
}

/** Forget the batches whose newest point is older than `KEPT_MS` before `now`. */
export function pruneBatches(sql: SqlStore, now: number): void {
  sql.exec('delete from batch where newest_at <= ?', now - KEPT_MS);
}

/** Store the reporter's opinions and contexts, over what was stored before. */
export function saveReporter(sql: SqlStore, reporter: Reporter): void {
  sql.exec(
    `insert into reporter values (1, ?, ?) on conflict (id) do update set
       opinions = excluded.opinions, contexts = excluded.contexts`,
    JSON.stringify([...reporter.opinions]),
    JSON.stringify([...reporter.contexts])
  );
}

/** What the object stored, as it was; undefined when it has stored nothing of the reporter. */
export function loadReporter(sql: SqlStore): Reporter | undefined {
  const [row] = sql.exec<ReporterRow>('select opinions, contexts from reporter').toArray();
  if (row === undefined) return undefined;
  const reporter = new Reporter();
  // SAFETY: both are stored as `saveReporter` wrote them: a map's entries, as JSON, with dates as text.
  const opinions = JSON.parse(row.opinions) as [string, StoredOpinion][];
  for (const [subjectId, { previous, ...sent }] of opinions)
    reporter.opinions.set(subjectId, { ...sent, previous: { ...previous, observedAt: new Date(previous.observedAt) } });
  // SAFETY: as above.
  const contexts = JSON.parse(row.contexts) as [string, HeldContext][];
  for (const [subjectId, held] of contexts) reporter.contexts.set(subjectId, held);
  for (const batch of sql.exec<BatchRow>('select points from batch order by id').toArray()) {
    // SAFETY: a batch's points are stored as `keepBatch` wrote them.
    const points = JSON.parse(batch.points) as StoredPoint[];
    reporter.window.keep(points.map(point => ({ ...point, observedAt: new Date(point.observedAt) })));
  }
  return reporter;
}
