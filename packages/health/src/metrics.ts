import type { MetricDefinition, MetricDimensions, MetricSummary } from '@conservationtv/reports';

// The metrics an evaluator may read (evaluator.ts): one reporter's series about one subject, as of the evaluation's
// time and no later, so judging the same reports twice gives the same opinion, and a late batch is judged as of its
// own time. An evaluator asks for what its opinion rests on, as it goes. Whoever judges gives it the metrics: the
// studio API from what it has stored, an agent from what it has summarised and not yet sent.

/** The furthest back an evaluation may read. */
export const MAX_LOOKBACK_SECONDS = 60 * 60;

/** One series of a metric, as read: a summary of its points, and when the newest was observed. */
export interface Reading {
  seriesId: string;
  dimensions: MetricDimensions;
  summary: MetricSummary;
  observedAt: Date;
}

/** One reporter's metrics about one subject, as of the evaluation's time. Each read returns every matching series. */
export interface SubjectMetrics {
  /**
   * Each series' points over the last `seconds`, summarised as one: the least and greatest values, the mean weighted
   * by samples, the last value and how many samples. A series with no points then is absent.
   */
  over(metric: MetricDefinition, seconds: number, dimensions?: MetricDimensions): Promise<Reading[]>;
  /**
   * The same reporter's metrics about another subject, as of the same time: the hop before this one, such as the
   * exposure a publisher reads, or the programme a forward sends. Its reads are recorded with this subject's.
   */
  about(subjectId: string): SubjectMetrics;
}
