import type { MetricDefinition } from '@conservationtv/reports';
import { BehaviorSubject } from 'rxjs';
import { type Metric, type MetricQueue, summary, useMetricReporter } from './reporter.ts';

export interface SamplerStatus {
  /** Whether it is sampling. */
  running: boolean;
  pending: number;
  /** Metrics accepted since the agent started; carried across spec changes. */
  submitted: number;
  lastSubmittedAt: string | null;
  /** Why the last sample or submission failed; cleared by the next submission. */
  lastError: string | null;
}

const STOPPED: SamplerStatus = { running: false, pending: 0, submitted: 0, lastSubmittedAt: null, lastError: null };

export interface SeriesTarget {
  subjectId: string | undefined;
  dimensions: Record<string, string>;
}

/**
 * How often the agent reports what it measures: the machine's samples, and each monitor's summaries, other than the
 * channels' platforms, which learn nothing new more often than once a minute (output/channels/runtime.ts). The studio
 * API judges each subject's health as its reports arrive, so this is also how soon a change in it can be seen.
 */
export const REPORT_INTERVAL_MS = 15_000;

export interface SamplerTiming {
  sampleMs: number;
  reportMs: number;
}

export class IntervalSamples {
  private readonly series = new Map<string, Map<MetricDefinition, number[]>>();

  /** Add one sample of `metric` to the series `key`. */
  add(key: string, metric: MetricDefinition, value: number): void {
    const values = this.values(key, metric);
    values.push(value);
  }

  /** The series `key`'s samples of `metric` so far, to add to. */
  values(key: string, metric: MetricDefinition): number[] {
    const metrics = this.series.get(key) ?? new Map<MetricDefinition, number[]>();
    this.series.set(key, metrics);
    const values = metrics.get(metric) ?? [];
    metrics.set(metric, values);
    return values;
  }

  keys(): IterableIterator<string> {
    return this.series.keys();
  }

  /** Each series' summary of every metric it has samples of, with `dimensions`. */
  summaries(key: string, dimensions: Record<string, string>): Metric[] {
    const metrics = this.series.get(key) ?? new Map<MetricDefinition, number[]>();
    const sampled = [...metrics].filter(([, values]) => values.length > 0);
    return sampled.map(([metric, values]) => summary(metric, values, dimensions));
  }
}

export interface SamplerOptions<Extra> {
  stopped: Extra;
  /** Take one sample into `samples`. A throw is the status's `lastError`, and samples nothing more. */
  sample(samples: IntervalSamples): Promise<void> | void;
  /** What the series `key`'s summaries are about, or undefined to leave it out. Without it, the key is the subject. */
  target?(key: string): SeriesTarget | undefined;
}

export class Sampler<Extra> {
  readonly status$: BehaviorSubject<SamplerStatus & Extra>;
  private readonly queue: MetricQueue;
  private own: SamplerStatus = STOPPED;
  private extra: Extra;
  private timer: ReturnType<typeof setInterval> | undefined = undefined;
  /** When the interval being sampled began, in milliseconds since the epoch. */
  private intervalStartedAt = 0;
  private interval = new IntervalSamples();
  private ticking = false;
  private reporting = false;

  constructor(private readonly options: SamplerOptions<Extra>) {
    this.extra = options.stopped;
    this.status$ = new BehaviorSubject({ ...options.stopped, ...STOPPED });
    const reporter = useMetricReporter();
    this.queue = reporter.queue();
  }

  get running(): boolean {
    return this.timer !== undefined;
  }

  /** Sample afresh from now on, at `timing`: what this interval sampled so far is dropped, what was queued is kept. */
  start(timing: SamplerTiming): void {
    this.clear();
    this.intervalStartedAt = Date.now();
    this.timer = setInterval(() => void this.tick(timing), timing.sampleMs);
    this.set({ running: true });
  }

  /** Stop sampling, and drop what was not submitted. Safe when it never started. */
  stop(): void {
    this.clear();
    this.queue.clear();
    this.set({ running: false });
  }

  /** Stop the timer for good when the agent stops; not a removal, so the status is left as it was. */
  dispose(): void {
    this.clear();
    this.status$.complete();
  }

  update(changes: Partial<Extra>): void {
    this.extra = { ...this.extra, ...changes };
    this.set({});
  }

  /** Say why a sample failed, in the status, until the next submission. */
  failed(message: string): void {
    this.set({ lastError: message });
  }

  /** Sample, then report if the interval has ended. The report is not waited for. */
  private async tick(timing: SamplerTiming): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.sample();
      const elapsed = Date.now() - this.intervalStartedAt;
      if (elapsed + timing.sampleMs / 2 >= timing.reportMs) void this.report();
    } finally {
      this.ticking = false;
    }
  }

  private async sample(): Promise<void> {
    try {
      await this.options.sample(this.interval);
    } catch (error) {
      this.failed(error instanceof Error ? error.message : String(error));
    }
  }

  private async report(): Promise<void> {
    const interval = this.interval;
    this.interval = new IntervalSamples();
    const now = new Date();
    this.intervalStartedAt = now.getTime();
    const observedAt = now.toISOString();
    for (const key of interval.keys()) {
      const target = this.targetOf(key);
      if (target === undefined) continue;
      const metrics = interval.summaries(key, target.dimensions);
      if (metrics.length > 0) this.queue.queue(observedAt, metrics, target.subjectId);
    }
    this.set({});
    if (this.reporting || this.queue.queued === 0) return;
    this.reporting = true;
    try {
      const { accepted, submittedAt } = await this.queue.submit();
      const submitted = this.own.submitted + accepted;
      this.set({ submitted, lastSubmittedAt: submittedAt, lastError: null });
    } catch (error) {
      this.failed(error instanceof Error ? error.message : String(error));
    } finally {
      this.reporting = false;
    }
  }

  private targetOf(key: string): SeriesTarget | undefined {
    const { target } = this.options;
    if (target === undefined) return { subjectId: key, dimensions: {} };
    return target(key);
  }

  private set(changes: Partial<SamplerStatus>): void {
    this.own = { ...this.own, ...changes, pending: this.queue.queued };
    if (this.status$.closed) return;
    this.status$.next({ ...this.extra, ...this.own });
  }

  private clear(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.interval = new IntervalSamples();
  }
}

export function addRate(into: number[], current: number, previous: number, seconds: number, scale: number): void {
  const moved = current - previous;
  if (moved >= 0) into.push((moved * scale) / seconds);
}
