import {
  type Evaluator,
  evaluators,
  formOpinion,
  type JudgedKind,
  judgedKindOf,
  type Opinion,
  type PreviousOpinion,
  type Subject
} from '@conservationtv/health';
import { and, eq, gt } from 'drizzle-orm';
import { metricPoints, metricSeries, reporterOpinions } from '../db/schema.ts';
import { trustedTransaction, useDB } from '../db/transaction.ts';
import { contexts, type LoadContexts } from './contexts.ts';
import { KEPT_MS, Window, windowMetrics, type WindowPoint } from './windows.ts';

// Judging one reporter's batch, in the reporter's own object (src/health/reporter-host.ts): the batch's points are
// kept with those before them, and each subject they are about is judged again (@conservationtv/health's evaluators,
// as the agent judges itself) from what is kept, against what the topology expects of it, which is the one thing read
// from Postgres, and that at most every `CONTEXTS_HELD_MS`. The reporter's last opinion of each subject is kept too,
// so the next is formed from it. All of it is held in memory (`Reporter`), and stored by the object a batch at a time
// (src/health/reporter-storage.ts).
//
// An opinion goes on to the organisation's object (src/health/organisation-host.ts), which keeps it in Postgres and
// combines it into the subject's state, only when it is news: the first, one that differs in activity, in health, in
// any check's health or in a change it is waiting on, or one whose expiry, as last sent, is half spent. It counts
// as sent once the organisation's object has taken it (`markSent`), so one lost on the way is sent with the next batch.
// So a subject that says the same thing batch after batch costs a judgement here and nothing more, until its opinion
// needs renewing before it goes stale. Its findings' words (`Ready 98% of the last 2 min`) are as of the last that was sent.
//
// A subject the reporter has stopped reporting about (a camera its agent no longer runs, an output moved to another)
// is retired (`absentSubjects`): every batch carries each series the device still measures, so one with nothing in
// `ABSENT_MS` up to the batch's newest point is no longer measured, and its opinion is ended rather than left to lapse.
//
// An object with nothing stored (the first after this was deployed, or one whose storage was lost) takes what Postgres
// has of its reporter (`hydrateReporter`), so it judges as it would have had it never stopped.

/** One subject's opinion, sent on to the organisation's object. */
export interface OpinionUpdate {
  subjectId: string;
  opinion: Opinion;
}

/** The batch a reporter's object judges: the points just stored, each with its series. */
export interface JudgedBatch {
  organisationId: string;
  reporterId: string;
  points: WindowPoint[];
}

/**
 * How long what the topology expects of a subject is taken as read: a change to it (a camera switched off) is judged
 * by within this.
 */
const CONTEXTS_HELD_MS = 30_000;

/** What the topology expected of a subject when it was read, or that it is gone from it. */
export interface HeldContext {
  found: boolean;
  context: unknown;
  readAt: number;
}

/** What a reporter's object keeps in memory to judge from. */
export class Reporter {
  /** Its points of late. */
  readonly window = new Window();
  /** Its last opinion of each subject, and what was last sent of it, by subject. */
  readonly opinions = new Map<string, KeptOpinion>();
  /** What the topology expects of each subject, as last read, by subject. */
  readonly contexts = new Map<string, HeldContext>();
}

/** An opinion as what makes it news: its activity, its health, each check's health, and any change it waits on. */
function signatureOf({ activity, health, state }: Pick<Opinion, 'activity' | 'health' | 'state'>): string {
  const checks = state.findings.map(finding => `${finding.check}=${finding.health}`).sort();
  return [activity, health, state.pending?.health ?? '', ...checks].join(' ');
}

/** A subject's last opinion, to form the next from, and what was last sent of it. */
export interface KeptOpinion {
  previous: PreviousOpinion;
  sentSignature: string | null;
  sentExpiresAt: number | null;
}

/**
 * Keep that `updates` were sent: only once the organisation's object has taken them, so one that never arrived is sent
 * again with the next batch.
 */
export function markSent(reporter: Reporter, updates: readonly OpinionUpdate[]): void {
  for (const { subjectId, opinion } of updates) {
    const kept = reporter.opinions.get(subjectId);
    if (kept === undefined) continue;
    kept.sentSignature = signatureOf(opinion);
    kept.sentExpiresAt = opinion.expiresAt.getTime();
  }
}

/** Keep a subject's new opinion to form the next from, with what was last sent of it as it was. */
function keepJudged(reporter: Reporter, subjectId: string, opinion: Opinion, kept: KeptOpinion | undefined) {
  const { health, activity, state, observedAt } = opinion;
  const sentSignature = kept?.sentSignature ?? null;
  const sentExpiresAt = kept?.sentExpiresAt ?? null;
  reporter.opinions.set(subjectId, { previous: { health, activity, state, observedAt }, sentSignature, sentExpiresAt });
}

/** Whether an opinion is to be sent on, given what was last sent of the subject. */
function isNews(opinion: Opinion, kept: KeptOpinion | undefined): boolean {
  if (kept === undefined || kept.sentSignature === null || kept.sentExpiresAt === null) return true;
  if (kept.sentSignature !== signatureOf(opinion)) return true;
  // Renew it once a quarter of what was sent has passed: with an agent reporting every three minutes while nothing
  // changes, every batch, so two can be lost, or arrive behind an agent's slow clock, before it lapses.
  const at = opinion.observedAt.getTime();
  const lasts = opinion.expiresAt.getTime() - at;
  return kept.sentExpiresAt - at < (lasts * 3) / 4;
}

/**
 * What Postgres has of a reporter, for an object with nothing of its own (src/health/reporter-storage.ts): its last
 * opinions, as the organisation's object took them, and its points of the last `KEPT_MS`, which are also returned, to
 * be stored.
 */
export async function hydrateReporter(organisationId: string, reporterId: string, now: number) {
  const reporter = new Reporter();
  const { opinions, points } = await trustedTransaction(
    async () => {
      const db = useDB({ trusted: true });
      const opinionRows = await db
        .select({
          subjectId: reporterOpinions.subjectId,
          health: reporterOpinions.health,
          activity: reporterOpinions.activity,
          state: reporterOpinions.state,
          observedAt: reporterOpinions.observedAt,
          expiresAt: reporterOpinions.expiresAt
        })
        .from(reporterOpinions)
        .where(and(eq(reporterOpinions.organisationId, organisationId), eq(reporterOpinions.reporterId, reporterId)));
      const pointRows = await db
        .select({
          seriesId: metricPoints.seriesId,
          subjectId: metricSeries.subjectId,
          name: metricSeries.name,
          unit: metricSeries.unit,
          dimensions: metricSeries.dimensions,
          observedAt: metricPoints.observedAt,
          min: metricPoints.min,
          max: metricPoints.max,
          avg: metricPoints.avg,
          last: metricPoints.last,
          count: metricPoints.count
        })
        .from(metricPoints)
        .innerJoin(metricSeries, eq(metricSeries.id, metricPoints.seriesId))
        .where(
          and(
            eq(metricSeries.organisationId, organisationId),
            eq(metricSeries.reporterId, reporterId),
            eq(metricPoints.organisationId, organisationId),
            gt(metricPoints.observedAt, new Date(now - KEPT_MS))
          )
        );
      return { opinions: opinionRows, points: pointRows };
    },
    { name: 'health.hydrate' }
  );
  const kept: WindowPoint[] = points.map(({ min, max, avg, last, count, ...point }) => ({
    ...point,
    summary: { min, max, avg, last, count }
  }));
  reporter.window.keep(kept);
  for (const { subjectId, expiresAt, ...previous } of opinions)
    reporter.opinions.set(subjectId, {
      previous,
      sentSignature: signatureOf(previous),
      sentExpiresAt: expiresAt.getTime()
    });
  return { reporter, points: kept };
}

/** A subject a batch is about, to be judged as of its newest point there. */
interface JudgedSubject {
  kind: JudgedKind;
  subjectId: string;
  entityId: string;
  at: Date;
}

/** The subjects `points` are about that are judged, each as of its newest point among them. */
function judgedOf(points: readonly WindowPoint[]): JudgedSubject[] {
  const newest = new Map<string, Date>();
  for (const point of points) {
    const seen = newest.get(point.subjectId);
    if (seen === undefined || point.observedAt > seen) newest.set(point.subjectId, point.observedAt);
  }
  return [...newest].flatMap(([subjectId, at]) => {
    const kind = judgedKindOf(subjectId);
    if (kind === undefined) return [];
    return [{ kind, subjectId, at, entityId: subjectId.slice(subjectId.indexOf(':') + 1) }];
  });
}

/** What the topology expects of each subject judged, by subject, read for each kind at once; gone ones left out. */
async function loadContexts(organisationId: string, judged: readonly JudgedSubject[]) {
  const byKind = Map.groupBy(judged, ({ kind }) => kind);
  return trustedTransaction(
    async () => {
      const db = useDB({ trusted: true });
      const found = new Map<string, unknown>();
      for (const [kind, subjects] of byKind) {
        const load: LoadContexts<unknown> = contexts[kind];
        const loaded = await load(
          db,
          organisationId,
          subjects.map(({ entityId }) => entityId)
        );
        for (const { entityId, subjectId } of subjects)
          if (loaded.has(entityId)) found.set(subjectId, loaded.get(entityId));
      }
      return found;
    },
    { name: 'health.contexts' }
  );
}

/**
 * What the topology expects of each subject judged, by subject: as held, unless read longer than `CONTEXTS_HELD_MS`
 * ago, when all of those are read again at once. Gone ones are left out.
 */
async function contextsOf(reporter: Reporter, organisationId: string, judged: readonly JudgedSubject[], now: number) {
  const due = judged.filter(({ subjectId }) => {
    const held = reporter.contexts.get(subjectId);
    return held === undefined || now - held.readAt >= CONTEXTS_HELD_MS;
  });
  if (due.length > 0) {
    const loaded = await loadContexts(organisationId, due);
    for (const { subjectId } of due)
      reporter.contexts.set(subjectId, {
        found: loaded.has(subjectId),
        context: loaded.get(subjectId),
        readAt: now
      });
  }
  const found = new Map<string, unknown>();
  for (const { subjectId } of judged) {
    const held = reporter.contexts.get(subjectId);
    if (held?.found) found.set(subjectId, held.context);
  }
  return found;
}

/**
 * Keep the batch's points and judge each subject they are about, as of its newest point. Returns the opinions that
 * are news. A subject whose opinion already rests on newer points (a late batch) is left as it is.
 */
export async function judgeBatch(reporter: Reporter, batch: JudgedBatch, now: number): Promise<OpinionUpdate[]> {
  const { organisationId, reporterId, points } = batch;
  reporter.window.keep(points);
  reporter.window.prune(now);

  const judged = judgedOf(points);
  if (judged.length === 0) return [];
  const found = await contextsOf(reporter, organisationId, judged, now);

  const updates: OpinionUpdate[] = [];
  for (const { kind, subjectId, at, entityId } of judged) {
    const kept = reporter.opinions.get(subjectId);
    const previous = kept?.previous;
    if (previous !== undefined && previous.observedAt > at) continue;
    const subject: Subject = { organisationId, subjectId, entityId, reporterId, at };
    const { metrics, consulted } = windowMetrics(reporter.window, subjectId, at);
    // The registry holds each kind's evaluator beside the kind's context, which is what was just loaded.
    const evaluator: Evaluator = evaluators[kind];
    const opinion = await formOpinion(
      evaluator,
      { subject, metrics, context: found.get(subjectId), previous },
      consulted
    );
    keepJudged(reporter, subjectId, opinion, kept);
    if (isNews(opinion, kept)) updates.push({ subjectId, opinion });
  }
  return updates;
}

/**
 * How far behind a batch's newest point a subject's last may be before the reporter is taken to have stopped reporting
 * about it: over twice the slowest monitor's interval (a minute).
 */
const ABSENT_MS = 150_000;

/**
 * The subjects the reporter has an opinion of but has stopped reporting about, as of `batch`: forgotten here, and
 * returned, for the organisation's object to end what was sent of them.
 */
export function absentSubjects(reporter: Reporter, batch: JudgedBatch): string[] {
  if (batch.points.length === 0) return [];
  const newest = Math.max(...batch.points.map(point => point.observedAt.getTime()));
  const absent: string[] = [];
  for (const [subjectId, kept] of reporter.opinions) {
    if (kept.previous.observedAt.getTime() >= newest - ABSENT_MS) continue;
    reporter.opinions.delete(subjectId);
    reporter.contexts.delete(subjectId);
    if (kept.sentSignature !== null) absent.push(subjectId);
  }
  return absent;
}

/** Forget what was sent of every subject, so each one's next opinion is news. */
export function forgetSent(reporter: Reporter): void {
  for (const kept of reporter.opinions.values()) {
    kept.sentSignature = null;
    kept.sentExpiresAt = null;
  }
}
