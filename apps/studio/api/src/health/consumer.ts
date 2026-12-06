import {
  evaluators,
  formOpinion,
  type Evaluator,
  type Health,
  type JudgedKind,
  judgedKindOf,
  mostActive,
  type PreviousOpinion,
  type ReportedFinding,
  type Subject,
  worstHealth
} from '@conservationtv/health';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { reporterOpinions, subjectStates, subjectTransitions } from '../db/schema.ts';
import { type Transaction, trustedTransaction, useDB } from '../db/transaction.ts';
import { useEnvironment } from '../env/env.ts';
import { traced } from '../tracing/trace.ts';
import { contexts, type LoadContexts } from './contexts.ts';
import { metricReader, subjectMetrics } from './metrics.ts';
import { type Asked, type InTurn, oneAtATime, together } from './together.ts';
import { pokeOrganisationShows } from '../shows/pokes.ts';

// The state consumer: after a batch is stored (src/reports/ingest.ts), each subject its metrics are about is judged
// again by its kind's evaluator (@conservationtv/health), as the reporter's opinion of it, and the opinions of all
// its reporters are combined into its state. It judges from what is stored, not from the batch, so judging a subject
// again is harmless: a failed evaluation is put right by the next batch, and one of a late batch, older than the
// opinion it would replace, is skipped.
//
// A batch's subjects are judged side by side in one trusted transaction, holding a lock on each for the transaction,
// so two reporters' batches about one subject combine one after the other. Each subject is judged as if alone, but
// what they ask of the database in the same turn goes as one statement (src/health/together.ts), since a statement
// per subject and question was most of what a batch cost. Should that fail, each subject is judged again in a
// transaction of its own, so one that can't be judged doesn't keep the rest from it. A subject whose kind isn't judged
// by its own reports, or that names something outside the topology, is left alone. Each judgement is a
// `health.evaluate` span in the request's trace, with the subject, and what the reporter's opinion and the subject's
// state became. A batch that recorded a transition pokes the organisation's shows once it has committed, since a
// show's cards are chosen by its streams' states (src/shows/resolve.ts).

/** A judgement skipped: the reporter's opinion already rests on newer reports. */
interface LateEvaluation {
  late: true;
}

/** A judgement made: the reporter's opinion before and now, and the subject's state now. */
interface FormedEvaluation {
  late: false;
  previous?: Health;
  opinion: Health;
  /** Undefined only if no opinion of the subject was there to combine. */
  state?: Health;
  /** Whether the subject's state changed, so a transition was recorded. */
  transitioned: boolean;
}

/** What judging a subject again came to. */
type Evaluation = LateEvaluation | FormedEvaluation;

/** What a batch reported metrics about: each subject, as of its newest report. */
export interface Reported {
  organisationId: string;
  reporterId: string;
  subjects: Map<string, Date>;
}

/** A subject to judge, and its kind. */
interface Judged {
  kind: JudgedKind;
  subject: Subject;
}

/**
 * Judge each reported subject again, and combine its state: together, or one at a time if that fails. A subject that
 * fails then is logged, and the rest go on. Once any recorded a transition, the organisation's shows are poked to look
 * again (src/shows/pokes.ts): a card may have changed.
 */
export async function evaluateReported({ organisationId, reporterId, subjects }: Reported) {
  const judged: Judged[] = [];
  for (const [subjectId, at] of subjects) {
    const kind = judgedKindOf(subjectId);
    if (kind === undefined) continue;
    const entityId = subjectId.slice(subjectId.indexOf(':') + 1);
    judged.push({ kind, subject: { organisationId, subjectId, entityId, reporterId, at } });
  }
  if (judged.length === 0) return;
  const judgedTogether = evaluateTogether(organisationId, reporterId, judged);
  const transitioned = await judgedTogether.catch((error: Error) =>
    evaluateApart(organisationId, reporterId, judged, String(error))
  );
  if (transitioned) pokeOrganisationShows(organisationId);
}

/**
 * Judge each subject in a transaction of its own, after judging them together failed because of `cause`, and say
 * whether any's state changed. A subject that fails again is logged; one judged alone already has failed, and is.
 */
async function evaluateApart(organisationId: string, reporterId: string, judged: Judged[], cause: string) {
  const failed = (subjectId: string, why: string) =>
    console.warn(JSON.stringify({ event: 'subject_evaluation_failed', subjectId, reporterId, cause: why }));
  const [only] = judged;
  if (only !== undefined && judged.length === 1) {
    failed(only.subject.subjectId, cause);
    return false;
  }
  console.warn(JSON.stringify({ event: 'subject_evaluations_retried', reporterId, cause }));
  let transitioned = false;
  for (const each of judged) {
    try {
      if (await evaluateTogether(organisationId, reporterId, [each])) transitioned = true;
    } catch (error) {
      failed(each.subject.subjectId, String(error));
    }
  }
  return transitioned;
}

/**
 * Judge one reporter's subjects in one trusted transaction, each in a span of its own, and say whether any's state
 * changed. Every judgement is waited for, so none is still asking once the transaction ends; if any failed, so does
 * the transaction.
 */
function evaluateTogether(organisationId: string, reporterId: string, judged: Judged[]) {
  return trustedTransaction(
    async () => {
      const db = useDB({ trusted: true });
      const inTurn = oneAtATime();
      const subjectIds = judged.map(({ subject }) => subject.subjectId);
      await inTurn(() => lockSubjects(db, organisationId, subjectIds));
      const store = opinionStore(db, inTurn, organisationId, reporterId);
      const outcomes = await Promise.allSettled(
        judged.map(({ kind, subject }) =>
          traced(
            'health.evaluate',
            { 'studio.subject.id': subject.subjectId, 'studio.subject.kind': kind },
            async span => {
              const evaluation = await evaluateSubject(kind, subject, store);
              span.setAttributes(evaluationAttributes(evaluation));
              return evaluation;
            }
          )
        )
      );
      const evaluations: Evaluation[] = [];
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') throw outcome.reason;
        evaluations.push(outcome.value);
      }
      return evaluations.some(evaluation => !evaluation.late && evaluation.transitioned);
    },
    { name: 'reports.judge' }
  );
}

/**
 * Lock each subject for the transaction, in one order whatever the batch's, so two batches about the same subjects
 * never wait on each other.
 */
async function lockSubjects(db: Transaction, organisationId: string, subjectIds: string[]) {
  const keys = subjectIds.map(subjectId => `${organisationId}/${subjectId}`).sort();
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(locked.key, 0)) from jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) with ordinality as locked(key, position) order by locked.position`
  );
}

/** What a judgement came to, as its span's attributes. */
function evaluationAttributes(evaluation: Evaluation) {
  if (evaluation.late) return { 'studio.health.late': true };
  return {
    'studio.health.late': false,
    'studio.health.opinion.previous': evaluation.previous,
    'studio.health.opinion': evaluation.opinion,
    'studio.health.state': evaluation.state
  };
}

type OpinionStore = ReturnType<typeof opinionStore>;

/** A row that names the subject it is about. */
interface AboutSubject {
  subjectId: string;
}

async function evaluateSubject(kind: JudgedKind, subject: Subject, store: OpinionStore): Promise<Evaluation> {
  const { subjectId, at } = subject;
  const previous = await store.previous(subjectId);
  // A late batch: the opinion already rests on newer reports.
  if (previous !== undefined && previous.observedAt > at) return { late: true };

  const context = await store.context(kind, subject.entityId);
  const { metrics, consulted } = subjectMetrics(subject, store.read);
  // The registry holds each kind's evaluator beside the kind's context, which is what was just loaded.
  const evaluator: Evaluator = evaluators[kind];
  const formed = await formOpinion(evaluator, { subject, metrics, context, previous }, consulted);
  const opinion = { ...formed, evidenceReportIds: [] };
  await store.save({ subjectId, ...opinion });

  const combined = await combine(subjectId, store);
  const { state, transitioned } = combined ?? { state: undefined, transitioned: false };
  return { late: false, previous: previous?.health, opinion: opinion.health, state, transitioned };
}

/** The value a conflicting insert would have set: `excluded.<column>`. */
function excluded(column: AnyPgColumn) {
  return sql`excluded.${sql.identifier(column.name)}`;
}

/**
 * What judging one reporter's subjects reads and writes of opinions and states, in the trusted transaction `db`: each
 * call is about one subject, and those made in the same turn go as one statement.
 */
function opinionStore(db: Transaction, inTurn: InTurn, organisationId: string, reporterId: string) {
  /** The answers to `subjectIds`, in their order, from rows that each name their subject. */
  const bySubject = <Row extends AboutSubject>(subjectIds: string[], rows: Row[]) => {
    const found = Map.groupBy(rows, row => row.subjectId);
    return subjectIds.map(subjectId => found.get(subjectId) ?? []);
  };

  /** Each kind's contexts, as asked for so far. */
  const asking = new Map<JudgedKind, Asked<string, unknown>>();

  return {
    read: metricReader(db, inTurn),

    /** What the subject is meant to be doing, as its kind's contexts are loaded; undefined once it is gone. */
    context(kind: JudgedKind, entityId: string) {
      const known = asking.get(kind);
      if (known !== undefined) return known(entityId);
      const load: LoadContexts<unknown> = contexts[kind];
      const asked = together(inTurn, async (entityIds: string[]) => {
        const found = await load(db, organisationId, entityIds);
        return entityIds.map(id => found.get(id));
      });
      asking.set(kind, asked);
      return asked(entityId);
    },

    /** The reporter's opinion of the subject as last saved, if it has one. */
    previous: together(inTurn, async (subjectIds: string[]) => {
      const rows = await db
        .select({
          subjectId: reporterOpinions.subjectId,
          health: reporterOpinions.health,
          activity: reporterOpinions.activity,
          state: reporterOpinions.state,
          observedAt: reporterOpinions.observedAt
        })
        .from(reporterOpinions)
        .where(
          and(
            eq(reporterOpinions.organisationId, organisationId),
            inArray(reporterOpinions.subjectId, subjectIds),
            eq(reporterOpinions.reporterId, reporterId)
          )
        );
      const opinions = bySubject(subjectIds, rows);
      return opinions.map(([opinion]): PreviousOpinion | undefined => opinion);
    }),

    /** Save the reporter's opinion of a subject, over the one it had. */
    save: together(
      inTurn,
      async (opinions: Omit<typeof reporterOpinions.$inferInsert, 'organisationId' | 'reporterId'>[]) => {
        await db
          .insert(reporterOpinions)
          .values(opinions.map(opinion => ({ organisationId, reporterId, ...opinion })))
          .onConflictDoUpdate({
            target: [reporterOpinions.subjectId, reporterOpinions.reporterId],
            set: {
              health: excluded(reporterOpinions.health),
              activity: excluded(reporterOpinions.activity),
              state: excluded(reporterOpinions.state),
              observedAt: excluded(reporterOpinions.observedAt),
              expiresAt: excluded(reporterOpinions.expiresAt),
              evidenceReportIds: excluded(reporterOpinions.evidenceReportIds)
            }
          });
        return opinions.map(() => undefined);
      }
    ),

    /** Every reporter's opinion of the subject, in the reporters' order. */
    opinions: together(inTurn, async (subjectIds: string[]) => {
      const rows = await db
        .select({
          subjectId: reporterOpinions.subjectId,
          reporterId: reporterOpinions.reporterId,
          health: reporterOpinions.health,
          activity: reporterOpinions.activity,
          state: reporterOpinions.state,
          observedAt: reporterOpinions.observedAt,
          expiresAt: reporterOpinions.expiresAt
        })
        .from(reporterOpinions)
        .where(
          and(eq(reporterOpinions.organisationId, organisationId), inArray(reporterOpinions.subjectId, subjectIds))
        )
        .orderBy(reporterOpinions.reporterId);
      return bySubject(subjectIds, rows);
    }),

    /** The subject's state as it stands, if it has one. */
    state: together(inTurn, async (subjectIds: string[]) => {
      const rows = await db
        .select({ subjectId: subjectStates.subjectId, health: subjectStates.health, activity: subjectStates.activity })
        .from(subjectStates)
        .where(and(eq(subjectStates.organisationId, organisationId), inArray(subjectStates.subjectId, subjectIds)));
      const states = bySubject(subjectIds, rows);
      return states.map(([state]) => state);
    }),

    /** Keep a subject's change of state. */
    transition: together(
      inTurn,
      async (transitions: Omit<typeof subjectTransitions.$inferInsert, 'organisationId'>[]) => {
        await db.insert(subjectTransitions).values(transitions.map(transition => ({ organisationId, ...transition })));
        return transitions.map(() => undefined);
      }
    ),

    /** Save a subject's state, over the one it had. */
    saveState: together(inTurn, async (states: Omit<typeof subjectStates.$inferInsert, 'organisationId'>[]) => {
      await db
        .insert(subjectStates)
        .values(states.map(state => ({ organisationId, ...state })))
        .onConflictDoUpdate({
          target: [subjectStates.organisationId, subjectStates.subjectId],
          set: {
            health: excluded(subjectStates.health),
            activity: excluded(subjectStates.activity),
            state: excluded(subjectStates.state),
            observedAt: excluded(subjectStates.observedAt),
            expiresAt: excluded(subjectStates.expiresAt),
            computedAt: excluded(subjectStates.computedAt),
            contributingReporterIds: excluded(subjectStates.contributingReporterIds),
            evidenceReportIds: excluded(subjectStates.evidenceReportIds)
          }
        });
      return states.map(() => undefined);
    })
  };
}

/** A subject's state as its opinions combine to, and whether it changed, so a transition was recorded. */
interface Combined {
  state: Health;
  transitioned: boolean;
}

/**
 * The subject's state from its reporters' opinions: of those still fresh, the most active's activity, and the worst
 * health of those that judged it (the `active` ones), with their findings. When none is fresh, the subject keeps what
 * it had, and goes stale with the newest of them. A state that differs in health or activity from the one before is a
 * transition, kept (`subject_transition`).
 */
async function combine(subjectId: string, store: OpinionStore): Promise<Combined | undefined> {
  const environment = useEnvironment();
  const now = new Date(environment.clock());
  const opinions = await store.opinions(subjectId);
  if (opinions.length === 0) return undefined;

  const fresh = opinions.filter(opinion => opinion.expiresAt > now);
  const reporting = fresh.length > 0 ? fresh : opinions;
  // One reporter that is asked for it judges it, whatever another finds idle: only those opinions are of its health.
  const activity = mostActive(reporting.map(opinion => opinion.activity));
  const contributing = reporting.filter(opinion => opinion.activity === activity);
  const health = worstHealth(contributing.map(opinion => opinion.health));
  // What couldn't be judged, such as a relay that isn't published to, only says something when nothing could be.
  const findings: ReportedFinding[] = contributing.flatMap(({ reporterId, state }) =>
    state.findings
      .filter(finding => health === 'unknown' || finding.health !== 'unknown')
      .map(finding => ({ ...finding, reporterId }))
  );
  const observedAt = new Date(Math.max(...contributing.map(opinion => opinion.observedAt.getTime())));
  const expiresAt = new Date(Math.max(...contributing.map(opinion => opinion.expiresAt.getTime())));
  const state = {
    health,
    activity,
    state: { findings },
    observedAt,
    expiresAt,
    computedAt: now,
    contributingReporterIds: contributing.map(opinion => opinion.reporterId),
    evidenceReportIds: []
  };
  const before = await store.state(subjectId);
  const transitioned = before === undefined || before.health !== health || before.activity !== activity;
  if (transitioned) {
    // A first state, or one that differs in health or activity from the one before, is a transition.
    await store.transition({
      subjectId,
      at: observedAt,
      health,
      activity,
      previousHealth: before?.health ?? null,
      previousActivity: before?.activity ?? null,
      findings
    });
  }
  await store.saveState({ subjectId, ...state });
  return { state: health, transitioned };
}
