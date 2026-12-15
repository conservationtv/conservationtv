import { type Consulted, MAX_LOOKBACK_SECONDS, type Reading, type SubjectMetrics } from '@conservationtv/health';
import { type MetricDimensions, mergeSummaries, type MetricSummary } from '@conservationtv/reports';

// The metrics a reporter's object judges from (src/health/reporter-host.ts): the points of its own series it has been
// handed of late, held in memory, rather than read back from Postgres for every batch. The object stores them a batch
// to a row (src/health/reporter-storage.ts), not a point to a row, since its storage bills every row written and every
// one deleted. An evaluator reads
// them as `@conservationtv/health` asks, as of the evaluation's time and no later, so judging the same reports twice
// gives the same opinion. Nothing is kept for longer than `KEPT_MS`, which is well beyond any check's window.

/**
 * How long points are kept: the evaluators' two-minute window (@conservationtv/health), with room for a batch that
 * arrives late, which is judged as of its own time.
 */
export const KEPT_MS = 5 * 60 * 1000;

/** One point of a series, as Postgres keeps it and the object is handed it. */
export interface WindowPoint {
  seriesId: string;
  subjectId: string;
  name: string;
  unit: string | null;
  dimensions: MetricDimensions;
  observedAt: Date;
  summary: MetricSummary;
}

/** A point of a series as kept: when its interval ended, in milliseconds since the epoch, and its summary. */
interface KeptPoint {
  observedAt: number;
  summary: MetricSummary;
}

/** A series as kept: what names it, and its points in time order. */
interface KeptSeries {
  seriesId: string;
  subjectId: string;
  name: string;
  unit: string | null;
  dimensions: MetricDimensions;
  points: KeptPoint[];
}

/** Where a series is found when read: its subject and metric. */
function readKey(subjectId: string, name: string) {
  return `${subjectId}\u0000${name}`;
}

/**
 * The points a reporter's object has been handed of late, by series, in memory. Points come in time order nearly
 * always; one that doesn't is put in its place.
 */
export class Window {
  /** Every series kept, by ID. */
  private readonly series = new Map<string, KeptSeries>();
  /** The series of each subject's metric, by `readKey`. */
  private readonly bySubject = new Map<string, Set<KeptSeries>>();

  /** Keep `points`; one already kept, of the same series and time, is left as it is, as Postgres does. */
  keep(points: readonly WindowPoint[]): void {
    for (const point of points) {
      const kept = this.seriesOf(point);
      const at = point.observedAt.getTime();
      // Where it goes: after the last point no later than it, which is nearly always the end.
      let index = kept.points.length;
      while (index > 0 && kept.points[index - 1]!.observedAt > at) index--;
      if (index > 0 && kept.points[index - 1]!.observedAt === at) continue;
      kept.points.splice(index, 0, { observedAt: at, summary: point.summary });
    }
  }

  /** Forget points older than `KEPT_MS` before `now`, and the series left with none. */
  prune(now: number): void {
    const cutoff = now - KEPT_MS;
    for (const kept of this.series.values()) {
      // Points are in time order: those before the first fresh one go, and a series with none fresh goes whole.
      const fresh = kept.points.findIndex(point => point.observedAt > cutoff);
      if (fresh >= 0) kept.points.splice(0, fresh);
      else this.forget(kept);
    }
  }

  /** The series of `subjectId`'s metric `name` in `unit`, in ID order. */
  seriesAbout(subjectId: string, name: string, unit: string | null): KeptSeries[] {
    const found = [...(this.bySubject.get(readKey(subjectId, name)) ?? [])];
    return found.filter(kept => kept.unit === unit).sort((a, b) => (a.seriesId < b.seriesId ? -1 : 1));
  }

  private forget(kept: KeptSeries) {
    this.series.delete(kept.seriesId);
    const key = readKey(kept.subjectId, kept.name);
    const siblings = this.bySubject.get(key);
    siblings?.delete(kept);
    if (siblings?.size === 0) this.bySubject.delete(key);
  }

  private seriesOf(point: WindowPoint): KeptSeries {
    const known = this.series.get(point.seriesId);
    if (known !== undefined) return known;
    const { seriesId, subjectId, name, unit, dimensions } = point;
    const kept: KeptSeries = { seriesId, subjectId, name, unit, dimensions, points: [] };
    this.series.set(seriesId, kept);
    const key = readKey(subjectId, name);
    const siblings = this.bySubject.get(key) ?? new Set();
    siblings.add(kept);
    this.bySubject.set(key, siblings);
    return kept;
  }
}

/**
 * The evaluators' view of the points kept about `subjectId`, as of `at`, and what it was asked, so the opinion says
 * what it was formed from. The same question is answered once per evaluation.
 */
export function windowMetrics(window: Window, subjectId: string, at: Date) {
  const asked = new Map<string, Reading[]>();
  const consulted: Consulted[] = [];
  const until = at.getTime();

  const read = (about: string, name: string, unit: string, seconds: number, dimensions: MetricDimensions) => {
    const from = until - seconds * 1000;
    // Each series with all of the dimensions asked for, and points in the window: one summary of them.
    const readings: Reading[] = [];
    for (const kept of window.seriesAbout(about, name, unit)) {
      if (!Object.entries(dimensions).every(([key, value]) => kept.dimensions[key] === value)) continue;
      const points = kept.points.filter(point => point.observedAt > from && point.observedAt <= until);
      const last = points.at(-1);
      if (last === undefined) continue;
      const summary = mergeSummaries(points.map(point => point.summary));
      readings.push({
        seriesId: kept.seriesId,
        dimensions: kept.dimensions,
        summary,
        observedAt: new Date(last.observedAt)
      });
    }
    return readings;
  };

  // A subject's metrics, as an evaluator reads them: each window read once per judgement, and only as far back as
  // the points are kept.
  const metricsAbout = (about: string): SubjectMetrics => ({
    async over(metric, seconds, dimensions = {}) {
      // Read at most as far back as is kept, and each window once: a second evaluator asking is given the first's.
      if (seconds <= 0 || seconds > MAX_LOOKBACK_SECONDS)
        throw new Error(`An evaluation reads at most ${MAX_LOOKBACK_SECONDS} seconds back, not ${seconds}`);
      const key = JSON.stringify([about, metric.name, metric.unit, seconds, dimensions]);
      const known = asked.get(key);
      if (known !== undefined) return known;
      const readings = read(about, metric.name, metric.unit, seconds, dimensions);
      asked.set(key, readings);
      consulted.push({ metric: metric.name, read: seconds, seriesIds: readings.map(({ seriesId }) => seriesId) });
      return readings;
    },
    about: metricsAbout
  });
  return { metrics: metricsAbout(subjectId), consulted };
}
