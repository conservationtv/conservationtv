import type { Activity, Health } from '@conservationtv/health';
import { and, eq, gt, inArray, lte, sql as raw } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { reporterOpinions, subjectStates, subjectTransitions } from '../db/schema.ts';
import { trustedTransaction, useDB } from '../db/transaction.ts';
import { combineOpinions, type CombinedState, type KeptOpinion } from './combine.ts';
import type { OpinionUpdate } from './judge.ts';

// An organisation's subject states, kept in Postgres alone, as its object (src/health/organisation-host.ts) writes
// them: every reporter's opinion of every subject (`reporter_opinion`), each subject's state combined from them
// (src/health/combine.ts, `subject_state`), and a transition whenever a state's health or activity changes. An opinion
// sent on by a reporter's object is written, and its subject's state combined again from what Postgres then has, in
// one transaction; the object takes one organisation's opinions one at a time, so nothing else writes them meanwhile.
//
// An opinion lapses when its reporter stops renewing it, or is ended sooner (`lapse`) when the reporter is known to
// have gone or to have stopped reporting about the subject. When one does (`expire`), its subject is combined again from
// the opinions still fresh, since another reporter's may now be the whole of it. With none left fresh, the subject is
// stale, which readers work out from its expiry (src/services/subjects.ts), so it is written nothing; the object only
// notices that it went quiet. Which opinions have lapsed is found by their expiry: those since the object last looked.

/** What changed, for whoever acts on it: whether any state's health or activity did, and whether any went quiet or came back. */
export interface Changed {
  transitioned: boolean;
  freshness: boolean;
}

const UNCHANGED: Changed = { transitioned: false, freshness: false };

/** An opinion that is news, with the reporter it is from. */
interface ReporterOpinionUpdate extends OpinionUpdate {
  reporterId: string;
}

/** A subject's state, as Postgres has it before a change. */
interface StateBefore {
  subjectId: string;
  health: Health;
  activity: Activity;
  expiresAt: Date;
}

/** A subject's state combined again, and how it compares with the one before. */
interface Recombined {
  subjectId: string;
  state: CombinedState;
  before: StateBefore | undefined;
  transitioned: boolean;
}

/** The value a conflicting insert would have set: `excluded.<column>`. */
function excluded(column: AnyPgColumn) {
  return raw`excluded.${raw.identifier(column.name)}`;
}

/** Every opinion of `subjectIds`, by subject, in reporter order. */
async function opinionsOf(organisationId: string, subjectIds: readonly string[]): Promise<Map<string, KeptOpinion[]>> {
  const db = useDB({ trusted: true });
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
    .where(and(eq(reporterOpinions.organisationId, organisationId), inArray(reporterOpinions.subjectId, subjectIds)))
    .orderBy(reporterOpinions.subjectId, reporterOpinions.reporterId);
  const kept = rows.map(({ state, ...opinion }) => ({ ...opinion, findings: state.findings }));
  return Map.groupBy(kept, opinion => opinion.subjectId);
}

/** The states of `subjectIds` as they are, by subject. */
async function statesOf(organisationId: string, subjectIds: readonly string[]): Promise<Map<string, StateBefore>> {
  const db = useDB({ trusted: true });
  const rows = await db
    .select({
      subjectId: subjectStates.subjectId,
      health: subjectStates.health,
      activity: subjectStates.activity,
      expiresAt: subjectStates.expiresAt
    })
    .from(subjectStates)
    .where(and(eq(subjectStates.organisationId, organisationId), inArray(subjectStates.subjectId, subjectIds)));
  return new Map(rows.map(row => [row.subjectId, row]));
}

/** Combine each of `subjectIds` again from its opinions; one with none is left out. */
async function recombine(organisationId: string, subjectIds: readonly string[], now: Date): Promise<Recombined[]> {
  const opinions = await opinionsOf(organisationId, subjectIds);
  const states = await statesOf(organisationId, subjectIds);
  return subjectIds.flatMap(subjectId => {
    // A subject with no opinion has no state to write; one with no state before has changed by having one.
    const state = combineOpinions(opinions.get(subjectId) ?? [], now);
    if (state === undefined) return [];
    const before = states.get(subjectId);
    const transitioned = before === undefined || before.health !== state.health || before.activity !== state.activity;
    return [{ subjectId, state, before, transitioned }];
  });
}

/** Write reporters' opinions. */
async function writeOpinions(organisationId: string, opinions: readonly ReporterOpinionUpdate[]) {
  const db = useDB({ trusted: true });
  await db
    .insert(reporterOpinions)
    .values(
      opinions.map(({ subjectId, reporterId, opinion }) => ({
        organisationId,
        subjectId,
        reporterId,
        ...opinion,
        evidenceReportIds: []
      }))
    )
    .onConflictDoUpdate({
      target: [reporterOpinions.subjectId, reporterOpinions.reporterId],
      set: {
        health: excluded(reporterOpinions.health),
        activity: excluded(reporterOpinions.activity),
        state: excluded(reporterOpinions.state),
        observedAt: excluded(reporterOpinions.observedAt),
        expiresAt: excluded(reporterOpinions.expiresAt)
      }
    });
}

/** Write states, and transitions for those whose health or activity changed. */
async function writeStates(organisationId: string, recombined: readonly Recombined[], now: Date) {
  if (recombined.length === 0) return;
  const db = useDB({ trusted: true });
  const transitions = recombined.filter(each => each.transitioned);
  if (transitions.length > 0)
    await db.insert(subjectTransitions).values(
      transitions.map(({ subjectId, state, before }) => ({
        // What the subject was before, which a subject's first state has nothing of.
        organisationId,
        subjectId,
        at: state.observedAt,
        health: state.health,
        activity: state.activity,
        previousHealth: before?.health ?? null,
        previousActivity: before?.activity ?? null,
        findings: state.findings
      }))
    );
  await db
    .insert(subjectStates)
    .values(
      recombined.map(({ subjectId, state }) => ({
        organisationId,
        subjectId,
        health: state.health,
        activity: state.activity,
        state: { findings: state.findings },
        observedAt: state.observedAt,
        expiresAt: state.expiresAt,
        computedAt: now,
        contributingReporterIds: state.contributingReporterIds,
        evidenceReportIds: []
      }))
    )
    .onConflictDoUpdate({
      target: [subjectStates.organisationId, subjectStates.subjectId],
      set: {
        health: excluded(subjectStates.health),
        activity: excluded(subjectStates.activity),
        state: excluded(subjectStates.state),
        observedAt: excluded(subjectStates.observedAt),
        expiresAt: excluded(subjectStates.expiresAt),
        computedAt: excluded(subjectStates.computedAt),
        contributingReporterIds: excluded(subjectStates.contributingReporterIds)
      }
    });
}

/**
 * Take a reporter's opinions: write them, combine each subject's state again, and write that, in one transaction.
 * Throws when the write fails, so the reporter sends them again.
 */
export async function takeOpinions(
  organisationId: string,
  reporterId: string,
  updates: readonly OpinionUpdate[],
  now: Date
): Promise<Changed> {
  if (updates.length === 0) return UNCHANGED;
  return trustedTransaction(
    async () => {
      const subjectIds = [...new Set(updates.map(update => update.subjectId))];
      const before = await statesOf(organisationId, subjectIds);
      await writeOpinions(
        organisationId,
        updates.map(update => ({ ...update, reporterId }))
      );
      const recombined = await recombine(organisationId, subjectIds, now);
      await writeStates(organisationId, recombined, now);
      return {
        transitioned: recombined.some(each => each.transitioned),
        // A subject comes back when a fresh opinion arrives for one that was stale.
        freshness: recombined.some(({ subjectId }) => {
          const was = before.get(subjectId);
          return was !== undefined && was.expiresAt <= now;
        })
      };
    },
    { name: 'health.opinions' }
  );
}

/** When the next opinion lapses after `after`, if any is fresh then. */
export async function nextExpiry(organisationId: string, after: Date): Promise<number | undefined> {
  const [row] = await trustedTransaction(
    () => {
      const db = useDB({ trusted: true });
      return db
        .select({ next: raw<Date | null>`min(${reporterOpinions.expiresAt})`.mapWith(reporterOpinions.expiresAt) })
        .from(reporterOpinions)
        .where(and(eq(reporterOpinions.organisationId, organisationId), gt(reporterOpinions.expiresAt, after)));
    },
    { name: 'health.next_expiry' }
  );
  return row?.next?.getTime() ?? undefined;
}

/**
 * Notice the opinions that lapsed after `since` and by `now`: combine again each subject with another still fresh, and
 * write it; one with none left fresh has gone quiet, which needs no write.
 */
export async function expire(organisationId: string, since: Date, now: Date): Promise<Changed> {
  return trustedTransaction(
    async () => {
      const db = useDB({ trusted: true });
      const lapsedRows = await db
        .selectDistinct({ subjectId: reporterOpinions.subjectId })
        .from(reporterOpinions)
        .where(
          and(
            eq(reporterOpinions.organisationId, organisationId),
            gt(reporterOpinions.expiresAt, since),
            lte(reporterOpinions.expiresAt, now)
          )
        );
      return noticeLapsed(
        organisationId,
        lapsedRows.map(row => row.subjectId),
        now
      );
    },
    { name: 'health.expire' }
  );
}

/**
 * What follows opinions of `lapsed` having lapsed, in the caller's transaction: each subject with another opinion
 * still fresh is combined again from those, and written; one with none left has gone quiet.
 */
async function noticeLapsed(organisationId: string, lapsed: readonly string[], now: Date): Promise<Changed> {
  if (lapsed.length === 0) return UNCHANGED;
  const opinions = await opinionsOf(organisationId, lapsed);
  const stillFresh = lapsed.filter(subjectId =>
    (opinions.get(subjectId) ?? []).some(opinion => opinion.expiresAt > now)
  );
  // Combined again from the fresh opinions alone (combineOpinions ignores the rest while any is fresh); one with
  // none is not combined at all, so old opinions of reporters long gone never make it a state.
  const recombined = await recombine(organisationId, stillFresh, now);
  await writeStates(organisationId, recombined, now);
  return {
    transitioned: recombined.some(each => each.transitioned),
    freshness: stillFresh.length < lapsed.length
  };
}

/**
 * End a reporter's opinions as of `at`, before they would have lapsed by themselves: all of them, when the reporter has
 * gone (the organisation's controller no longer hears it), or those of `subjectIds`, which it has stopped reporting
 * about. Each subject is then as it is when an opinion lapses: combined again from the opinions still fresh, or, with
 * none, quiet since `at`, which its state is written, since readers take a state as fresh until its own expiry.
 */
export async function lapse(
  organisationId: string,
  reporterId: string,
  subjectIds: readonly string[] | undefined,
  at: Date,
  now: Date
): Promise<Changed> {
  if (subjectIds?.length === 0) return UNCHANGED;
  return trustedTransaction(
    async () => {
      const db = useDB({ trusted: true });
      const ended = await db
        .update(reporterOpinions)
        .set({ expiresAt: at })
        .where(
          and(
            eq(reporterOpinions.organisationId, organisationId),
            eq(reporterOpinions.reporterId, reporterId),
            subjectIds === undefined ? undefined : inArray(reporterOpinions.subjectId, subjectIds),
            gt(reporterOpinions.expiresAt, at)
          )
        )
        .returning({ subjectId: reporterOpinions.subjectId });
      const lapsed = ended.map(row => row.subjectId);
      if (lapsed.length === 0) return UNCHANGED;
      const changed = await noticeLapsed(organisationId, lapsed, now);
      const opinions = await opinionsOf(organisationId, lapsed);
      const quiet = lapsed.filter(
        subjectId => !(opinions.get(subjectId) ?? []).some(opinion => opinion.expiresAt > now)
      );
      if (quiet.length > 0)
        await db
          .update(subjectStates)
          .set({ expiresAt: at })
          .where(
            and(
              eq(subjectStates.organisationId, organisationId),
              inArray(subjectStates.subjectId, quiet),
              gt(subjectStates.expiresAt, at)
            )
          );
      return changed;
    },
    { name: 'health.lapse' }
  );
}
