import { type Consulted, MAX_LOOKBACK_SECONDS, type Reading, type SubjectMetrics } from '@conservationtv/health';
import type { MetricDefinition, MetricDimensions, MetricSummary } from '@conservationtv/reports';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import type { Transaction } from '../db/transaction.ts';
import { metricPoints, metricSeries } from '../db/schema.ts';

import { type Asked, type InTurn, together } from './together.ts';

// The metrics an evaluator reads (@conservationtv/health), from what is stored: one reporter's series about one
// subject, as of the evaluation's time and no later, so judging the same reports twice gives the same opinion, and a
// late batch is judged as of its own time. Nothing is read that an evaluator does not ask for, the same question is
// read once per evaluation, and every read is recorded, so the opinion says what it was formed from. What a batch's
// subjects ask in the same turn is read with one statement (src/health/together.ts).

/** Whose series an evaluation reads, and as of when. */
export interface MetricScope {
  organisationId: string;
  subjectId: string;
  reporterId: string;
  at: Date;
}

/** One question of the database: a metric's series in a scope, over the seconds before the scope's time. */
interface MetricRead {
  scope: MetricScope;
  metric: MetricDefinition;
  seconds: number;
  dimensions: MetricDimensions;
}

/** Reads metrics in the trusted transaction `db`, those asked for in the same turn with one statement. */
export function metricReader(db: Transaction, inTurn: InTurn): Asked<MetricRead, Reading[]> {
  return together(inTurn, reads => summarisedPoints(db, reads));
}

/** A `SubjectMetrics` over the database, read through `read`, and what it was asked. */
export function subjectMetrics(scope: MetricScope, read: Asked<MetricRead, Reading[]>) {
  const asked = new Map<string, Promise<Reading[]>>();
  const consulted: Consulted[] = [];

  /** Read once per evaluation, and record what was read. A failed read fails only the questions it answers. */
  const remember = (
    about: string,
    metric: MetricDefinition,
    seconds: number,
    dimensions: MetricDimensions,
    load: () => Promise<Reading[]>
  ) => {
    const key = JSON.stringify([about, metric.name, metric.unit, seconds, dimensions]);
    const known = asked.get(key);
    if (known !== undefined) return known;
    const readings = load().then(rows => {
      consulted.push({ metric: metric.name, read: seconds, seriesIds: rows.map(({ seriesId }) => seriesId) });
      return rows;
    });
    asked.set(key, readings);
    return readings;
  };

  const metricsAbout = (subjectId: string): SubjectMetrics => ({
    over: (metric, seconds, dimensions = {}) => {
      if (seconds <= 0 || seconds > MAX_LOOKBACK_SECONDS)
        throw new Error(`An evaluation reads at most ${MAX_LOOKBACK_SECONDS} seconds back, not ${seconds}`);
      const about = { ...scope, subjectId };
      return remember(subjectId, metric, seconds, dimensions, () =>
        read({ scope: about, metric, seconds, dimensions })
      );
    },
    about: metricsAbout
  });
  return { metrics: metricsAbout(scope.subjectId), consulted };
}

function secondsBefore(at: Date, seconds: number) {
  const time = at.getTime();
  return new Date(time - seconds * 1000);
}

/**
 * Each read's series, in the reads' order: every series of its metric in its scope with all of its dimensions, whose
 * points were observed in its window, summarised as one. The reads go to the database as rows to join to, each with
 * its own window; the span of all their windows is given apart, as values the planner can leave whole chunks out by.
 */
async function summarisedPoints(db: Transaction, reads: MetricRead[]): Promise<Reading[][]> {
  const questions = reads.map(({ scope, metric, seconds, dimensions }, index) => ({
    index,
    organisation_id: scope.organisationId,
    subject_id: scope.subjectId,
    reporter_id: scope.reporterId,
    name: metric.name,
    unit: metric.unit,
    dimensions,
    since: secondsBefore(scope.at, seconds),
    until: scope.at
  }));
  const earliest = new Date(Math.min(...questions.map(({ since }) => since.getTime())));
  const latest = new Date(Math.max(...questions.map(({ until }) => until.getTime())));
  const question = sql`jsonb_to_recordset(${JSON.stringify(questions)}::jsonb) as question(index integer, organisation_id uuid, subject_id text, reporter_id text, name text, unit text, dimensions jsonb, since timestamptz, until timestamptz)`;
  const index = sql<number>`question.index`;
  const rows = await db
    .select({
      index,
      seriesId: metricPoints.seriesId,
      dimensions: metricSeries.dimensions,
      observedAt: sql`max(${metricPoints.observedAt})`.mapWith(metricPoints.observedAt),
      min: sql<number>`min(${metricPoints.min})`,
      max: sql<number>`max(${metricPoints.max})`,
      avg: sql<number>`sum(${metricPoints.avg} * ${metricPoints.count}) / sum(${metricPoints.count})`,
      last: sql<number>`last(${metricPoints.last}, ${metricPoints.observedAt})`,
      count: sql<number>`sum(${metricPoints.count})::integer`
    })
    .from(question)
    .innerJoin(
      metricSeries,
      and(
        sql`${metricSeries.organisationId} = question.organisation_id`,
        sql`${metricSeries.subjectId} = question.subject_id`,
        sql`${metricSeries.reporterId} = question.reporter_id`,
        sql`${metricSeries.name} = question.name`,
        sql`${metricSeries.unit} = question.unit`,
        sql`${metricSeries.dimensions} @> question.dimensions`
      )
    )
    .innerJoin(
      metricPoints,
      and(
        eq(metricPoints.seriesId, metricSeries.id),
        sql`${metricPoints.organisationId} = question.organisation_id`,
        sql`${metricPoints.observedAt} > question.since`,
        sql`${metricPoints.observedAt} <= question.until`,
        gt(metricPoints.observedAt, earliest),
        lte(metricPoints.observedAt, latest)
      )
    )
    .groupBy(index, metricPoints.seriesId, metricSeries.dimensions)
    .orderBy(index, metricPoints.seriesId);
  const answers: Reading[][] = reads.map(() => []);
  for (const { index: asked, ...row } of rows) answers[asked]?.push(readingOf(row));
  return answers;
}

interface PointRow extends MetricSummary {
  seriesId: string;
  dimensions: MetricDimensions;
  observedAt: Date;
}

function readingOf({ seriesId, dimensions, observedAt, min, max, avg, last, count }: PointRow): Reading {
  return { seriesId, dimensions, observedAt, summary: { min, max, avg, last, count } };
}
