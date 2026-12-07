import { and, eq, sql } from 'drizzle-orm';
import { reporterOpinions, subjectStates, subjectTransitions } from '../db/schema.ts';
import { trustedTransaction, useDB } from '../db/transaction.ts';
import { useEnvironment } from '../env/env.ts';
import { traced } from '../tracing/trace.ts';
import { type Evaluator, formOpinion, type Subject } from './evaluator.ts';
import { evaluatorOf } from './evaluators.ts';
import { type Health, mostActive, type ReportedFinding, worstHealth } from './health.ts';
import { subjectMetrics } from './metrics.ts';
import { pokeOrganisationShows } from '../shows/pokes.ts';

interface LateEvaluation {
  late: true;
}

interface FormedEvaluation {
  late: false;
  previous?: Health;
  opinion: Health;
  state?: Health;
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

export async function evaluateReported({ organisationId, reporterId, subjects }: Reported) {
  let transitioned = false;
  for (const [subjectId, at] of subjects) {
    const evaluator = evaluatorOf(subjectId);
    if (evaluator === null) continue;
    const entityId = subjectId.slice(subjectId.indexOf(':') + 1);
    const subject: Subject = { organisationId, subjectId, entityId, reporterId, at };
    try {
      await traced(
        'health.evaluate',
        { 'studio.subject.id': subjectId, 'studio.subject.kind': subjectId.slice(0, subjectId.indexOf(':')) },
        async span => {
          const evaluation = await trustedTransaction(() => evaluateSubject(evaluator, subject));
          span.setAttributes(evaluationAttributes(evaluation));
          if (!evaluation.late && evaluation.transitioned) transitioned = true;
        }
      );
    } catch (error) {
      console.warn(JSON.stringify({ event: 'subject_evaluation_failed', subjectId, reporterId, cause: String(error) }));
    }
  }
  if (transitioned) pokeOrganisationShows(organisationId);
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

async function evaluateSubject(evaluator: Evaluator, subject: Subject): Promise<Evaluation> {
  const db = useDB({ trusted: true });
  const { organisationId, subjectId, reporterId, at } = subject;
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${organisationId}/${subjectId}`}, 0))`);

  const [previous] = await db
    .select({
      health: reporterOpinions.health,
      activity: reporterOpinions.activity,
      state: reporterOpinions.state,
      observedAt: reporterOpinions.observedAt
    })
    .from(reporterOpinions)
    .where(
      and(
        eq(reporterOpinions.organisationId, organisationId),
        eq(reporterOpinions.subjectId, subjectId),
        eq(reporterOpinions.reporterId, reporterId)
      )
    );
  if (previous !== undefined && previous.observedAt > at) return { late: true };

  const context = await evaluator.context(subject);
  const { metrics, consulted } = subjectMetrics(subject);
  const formed = await formOpinion(evaluator, { subject, metrics, context, previous }, consulted);
  const opinion = { ...formed, evidenceReportIds: [] };
  await db
    .insert(reporterOpinions)
    .values({ organisationId, subjectId, reporterId, ...opinion })
    .onConflictDoUpdate({ target: [reporterOpinions.subjectId, reporterOpinions.reporterId], set: opinion });

  const combined = await combine(organisationId, subjectId);
  const { state, transitioned } = combined ?? { state: undefined, transitioned: false };
  return { late: false, previous: previous?.health, opinion: opinion.health, state, transitioned };
}

interface Combined {
  state: Health;
  transitioned: boolean;
}

async function combine(organisationId: string, subjectId: string): Promise<Combined | undefined> {
  const db = useDB({ trusted: true });
  const environment = useEnvironment();
  const now = new Date(environment.clock());
  const opinions = await db
    .select({
      reporterId: reporterOpinions.reporterId,
      health: reporterOpinions.health,
      activity: reporterOpinions.activity,
      state: reporterOpinions.state,
      observedAt: reporterOpinions.observedAt,
      expiresAt: reporterOpinions.expiresAt
    })
    .from(reporterOpinions)
    .where(and(eq(reporterOpinions.organisationId, organisationId), eq(reporterOpinions.subjectId, subjectId)))
    .orderBy(reporterOpinions.reporterId);
  if (opinions.length === 0) return undefined;

  const fresh = opinions.filter(opinion => opinion.expiresAt > now);
  const reporting = fresh.length > 0 ? fresh : opinions;
  const activity = mostActive(reporting.map(opinion => opinion.activity));
  const contributing = reporting.filter(opinion => opinion.activity === activity);
  const health = worstHealth(contributing.map(opinion => opinion.health));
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
  const [before] = await db
    .select({ health: subjectStates.health, activity: subjectStates.activity })
    .from(subjectStates)
    .where(and(eq(subjectStates.organisationId, organisationId), eq(subjectStates.subjectId, subjectId)));
  const transitioned = before === undefined || before.health !== health || before.activity !== activity;
  if (transitioned) {
    await db.insert(subjectTransitions).values({
      organisationId,
      subjectId,
      at: observedAt,
      health,
      activity,
      previousHealth: before?.health ?? null,
      previousActivity: before?.activity ?? null,
      findings
    });
  }
  await db
    .insert(subjectStates)
    .values({ organisationId, subjectId, ...state })
    .onConflictDoUpdate({ target: [subjectStates.organisationId, subjectStates.subjectId], set: state });
  return { state: health, transitioned };
}
