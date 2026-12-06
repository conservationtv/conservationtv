import {
  type DeviceContext,
  evaluators,
  type Evaluator,
  formOpinion,
  judgedKindOf,
  type Opinion,
  type PreviousOpinion,
  type Reading,
  type SubjectContexts,
  type SubjectMetrics
} from '@conservationtv/health';
import { type MetricDimensions, mergeSummaries, type MetricSummary } from '@conservationtv/reports';
import type { PendingMetric } from './reporter.ts';

// How often the agent reports what it measures. Its monitors summarise every `REPORT_INTERVAL_MS`, and the reporter
// (reporter.ts) sends every summary as it is while something about them is news, and one summary of each series every
// `QUIET_INTERVAL_MS` while nothing is. Most of the time nothing is: a healthy camera says the same thing every
// fifteen seconds, and the studio API stores and judges it each time.
//
// What is news is decided here, by forming the opinion the studio API forms (@conservationtv/health's `formOpinion`,
// with its evaluators, recovery window and hysteresis), over the summaries the agent has made in the window they
// judge: each subject the agent reports about is judged as the summaries arrive, from its last opinion here, and an
// opinion that differs from its last, in its activity, its health or any check's health, is news for `NEWS_HOLDS_MS`.
// So is a subject's first. A recovery is news as soon as the API would take it, not once the whole window has caught
// up. The studio API still forms the opinion that counts, from what it is sent: this only chooses how much of it to
// send, so it need not agree with it. It judges every subject as asked
// for (`ASSUMED`), since the agent isn't told what the topology expects of each: something idle or switched off reads
// as unwell here, steadily, and only a change is news.

/** How often the monitors summarise, and the reporter looks at what they have. */
export const REPORT_INTERVAL_MS = 15_000;

/** How often everything is sent while nothing is news: well inside the three minutes an opinion holds without a report. */
export const QUIET_INTERVAL_MS = 60_000;

/** How long after a judgement changed every summary is sent as it is: the window the evaluators judge over. */
const NEWS_HOLDS_MS = 120_000;

/** How long a summary is kept to judge from: the evaluators' window, and a report interval's slack. */
const KEPT_MS = NEWS_HOLDS_MS + 2 * REPORT_INTERVAL_MS;

/** The agent's own device, whose reports name no subject. */
const OWN = '';

/** What each kind of subject is taken to be meant to do: its job, asked for throughout. */
const ASSUMED: SubjectContexts = {
  device: { kind: 'camera', cameraState: 'enabled' },
  exposure: { published: true, upstreamExposureId: null, sourceOff: false, pushed: false },
  // No frame rate is expected, so OBS's is never too low: its skipped frames say when it struggles.
  program: { fps: 0 },
  forward: { enabled: true, outputId: '' },
  preview: { outputId: '' },
  recorder: null,
  channel: { forwarded: true }
};

/** The agent's own machine, as its device's context. */
const OWN_MACHINE: DeviceContext = { kind: 'agent', cameraState: null };

/** One summary of a series, and when its interval ended, in milliseconds since the epoch. */
interface Point {
  at: number;
  summary: MetricSummary;
}

/** A metric's series about a subject, and its summaries of late, oldest first. */
interface Series {
  name: string;
  unit: string | null;
  dimensions: MetricDimensions;
  points: Point[];
}

/** Each subject's series, by a key of what names them. */
type History = Map<string, Map<string, Series>>;

/** A metric's summary: a single value is a summary of one sample. */
export function summaryOf(payload: PendingMetric['payload']): MetricSummary {
  if ('summary' in payload) return payload.summary;
  const { value } = payload;
  return { min: value, max: value, avg: value, last: value, count: 1 };
}

/** What names a metric's series about its subject. */
export function seriesKey({ name, unit, dimensions = {} }: PendingMetric['payload']): string {
  const entries = Object.entries(dimensions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([name, unit ?? null, entries]);
}

/** An opinion as what would make it news: its activity, its health, and each check's health. */
function signatureOf({ activity, health, state }: Opinion): string {
  const checks = state.findings.map(finding => `${finding.check}=${finding.health}`).sort();
  return [activity, health, ...checks].join(' ');
}

/** A subject's last opinion here, as the next is formed from, and as what would make it news. */
interface Judgement {
  signature: string;
  /** Undefined for a subject that couldn't be judged. */
  previous: PreviousOpinion | undefined;
}

/** The evaluators' view of the summaries kept about `subject`, as of `at`. */
function metricsOf(history: History, subject: string, at: number): SubjectMetrics {
  return {
    // Each matching series' summaries in the window as one reading, in the order the series were first seen.
    async over(metric, seconds, dimensions = {}) {
      const readings: Reading[] = [];
      for (const [seriesId, series] of history.get(subject) ?? []) {
        // Only a series of the metric with all of the dimensions asked for, and only if it has points in the window:
        // then one summary of them.
        if (series.name !== metric.name || series.unit !== metric.unit) continue;
        if (!Object.entries(dimensions).every(([name, value]) => series.dimensions[name] === value)) continue;
        const points = series.points.filter(point => point.at > at - seconds * 1000 && point.at <= at);
        const newest = points.at(-1);
        if (newest === undefined) continue;
        const summary = mergeSummaries(points.map(point => point.summary));
        readings.push({ seriesId, dimensions: series.dimensions, summary, observedAt: new Date(newest.at) });
      }
      return readings;
    },
    about: other => metricsOf(history, other, at)
  };
}

/** Decides whether what the agent measures is news, from the summaries it is shown. */
export class Cadence {
  private readonly history: History = new Map();
  /** Each subject's last judgement. */
  private readonly judgements = new Map<string, Judgement>();
  private newsUntil = 0;

  /** Whether something is news at `now`, so every summary should be sent as it is. */
  news(now: number): boolean {
    return now < this.newsUntil;
  }

  /**
   * Take in summaries just made, and judge the subjects they are about again, as of `now`. `own` is the agent's
   * device as a subject, once known: reports about it are kept with those that name none.
   */
  async observe(metrics: PendingMetric[], own: string | null, now: number): Promise<void> {
    const subjects = new Set<string>();
    for (const metric of metrics) {
      const subject = metric.subjectId === undefined || metric.subjectId === own ? OWN : metric.subjectId;
      subjects.add(subject);
      this.keep(subject, metric);
    }
    this.forget(now);
    for (const subject of subjects) {
      const last = this.judgements.get(subject);
      const judgement = await this.judge(subject, last?.previous, now);
      this.judgements.set(subject, judgement);
      if (judgement.signature !== last?.signature) this.newsUntil = now + NEWS_HOLDS_MS;
    }
  }

  private keep(subject: string, { observedAt, payload }: PendingMetric): void {
    // Under its subject, then its series, either made here the first time it is seen.
    const about = this.history.get(subject) ?? new Map<string, Series>();
    this.history.set(subject, about);
    const key = seriesKey(payload);
    const { name, unit = null, dimensions = {} } = payload;
    const series = about.get(key) ?? { name, unit, dimensions, points: [] };
    about.set(key, series);
    series.points.push({ at: Date.parse(observedAt), summary: summaryOf(payload) });
  }

  /** Drop summaries too old to judge from, and what is left with none: a subject no longer reported about. */
  private forget(now: number): void {
    // Each series loses its old summaries, and goes once it has none; a subject goes, with its judgement, once it has
    // no series.
    for (const [subject, about] of this.history) {
      for (const [key, series] of about) {
        series.points = series.points.filter(point => point.at > now - KEPT_MS);
        if (series.points.length === 0) about.delete(key);
      }
      if (about.size > 0) continue;
      this.history.delete(subject);
      this.judgements.delete(subject);
    }
  }

  /**
   * The subject's opinion as of `now`, formed from its last as the API forms one: one that can't be made is its own,
   * so it is news once.
   */
  private async judge(subject: string, previous: PreviousOpinion | undefined, now: number): Promise<Judgement> {
    const subjectId = subject === OWN ? 'device:' : subject;
    const kind = judgedKindOf(subjectId);
    if (kind === undefined) return { signature: 'unjudged', previous: undefined };
    // The registry holds each kind's evaluator beside the kind's context, which is what it is given here.
    const evaluator: Evaluator = evaluators[kind];
    const context = subject === OWN ? OWN_MACHINE : this.assumed(kind);
    const entityId = subjectId.slice(subjectId.indexOf(':') + 1);
    const judged = { organisationId: '', subjectId, entityId, reporterId: OWN, at: new Date(now) };
    try {
      const metrics = metricsOf(this.history, subject, now);
      const opinion = await formOpinion(evaluator, { subject: judged, metrics, context, previous }, []);
      const { health, activity, state, observedAt } = opinion;
      return { signature: signatureOf(opinion), previous: { health, activity, state, observedAt } };
    } catch (error) {
      return { signature: `failed ${String(error)}`, previous: undefined };
    }
  }

  /**
   * What a subject of `kind` is taken to be meant to do. A forward and a preview send on their output's programme,
   * which is the one programme the agent reports about, when it reports about one.
   */
  private assumed<Kind extends keyof SubjectContexts>(kind: Kind): SubjectContexts[keyof SubjectContexts] {
    if (kind !== 'forward' && kind !== 'preview') return ASSUMED[kind];
    const programs = [...this.history.keys()].filter(subject => subject.startsWith('program:'));
    const [program] = programs;
    const outputId = program === undefined || programs.length > 1 ? '' : program.slice('program:'.length);
    return { ...ASSUMED[kind], outputId };
  }
}
