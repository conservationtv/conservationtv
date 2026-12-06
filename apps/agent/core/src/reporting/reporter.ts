import { deviceSubject, mergeSummaries, summarise, type MetricDefinition } from '@conservationtv/reports';
import type { Client, PostReportsData } from '@conservationtv/studio-sdk';
import { createStore } from '@conservationtv/store';
import type { AgentConfiguration } from '../config.ts';
import { Cadence, QUIET_INTERVAL_MS, REPORT_INTERVAL_MS, seriesKey, summaryOf } from './cadence.ts';
import { useStudio } from '../studio.ts';

// Reports to the studio API (`reports.submit`), signed as the agent's device, and about it, `device:<id>`, unless
// queued about another subject, such as an exposure: its monitors' metrics, from a queue each, and what the agent did
// or said, its events and logs, from its journal (journal.ts). The agent knows only its key, so it asks the studio API
// who it is (`whoami.get`) before its first submission, and again until it gets an answer.
//
// The agent has one reporter, and everything it reports goes in one batch: the reporter looks every
// `REPORT_INTERVAL_MS` at what its monitors' queues and the journal hold, and sends it all together, or holds it for
// the next look. How often it sends is by whether there is news (cadence.ts):
//
//   - while something the agent measures is news, every look: each summary as its monitor made it;
//   - whenever the journal has something, that look: an event or a log is news of its own;
//   - otherwise every `QUIET_INTERVAL_MS`: each series' summaries since the last batch merged into one, which says
//     the same of the minute as they did of its parts, less when within it.
//
// Each monitor still has a queue of its own (`MetricReporter.queue`), so one monitor stopping never drops another's
// metrics, and what a monitor says is pending, or was accepted, is only its own.
//
// A batch that fails is kept and sent with the next look, each queue dropping its oldest beyond one batch. The API does
// not deduplicate events or logs, so a batch that failed after being stored may store them twice: these are cheap
// operational signals, and losing a gap is worse.

type Report = PostReportsData['body']['reports'][number];
type MetricReport = Extract<Report, Record<'kind', 'metric'>>;
/** One metric, as the studio API takes it. */
export type Metric = MetricReport['payload'];

/** A report of any kind not yet accepted. Without a subject it is about the device, known on submission. */
export type PendingReport = WithoutSubject<Report>;
/** Each kind of report, its subject optional. */
type WithoutSubject<Each> = Each extends Report ? Omit<Each, 'subjectId'> & OptionalSubject : never;
interface OptionalSubject {
  subjectId?: string;
}

/** A metric not yet accepted. Without a subject it is about the device, known on submission. */
export type PendingMetric = Extract<PendingReport, Record<'kind', 'metric'>>;

/** Something that holds reports for the reporter to send: a monitor's queue, or the journal. */
export interface ReportSource {
  /** What it holds, oldest first. It keeps them until told they were accepted. */
  held(): PendingReport[];
  /** Those of `sent` it held were accepted. */
  accepted(sent: ReadonlySet<PendingReport>, submission: Submission): void;
  /** A batch with some of what it held failed, and why. */
  failed(reason: string): void;
}

/** What a monitor is told of its queue's metrics. */
export interface QueueListener {
  /** `accepted` of them were, at `submittedAt`. */
  accepted(submission: Submission): void;
  /** A batch they were in failed, and why; they are kept for the next. */
  failed(reason: string): void;
}

/** A report to send, and the pending reports it stands for: itself, or the summaries merged into it. */
interface Outgoing {
  report: PendingReport;
  covers: PendingReport[];
}

/** The studio API, signed as the agent's device, and the subject that device reports about itself as. */
interface Studio {
  client: Client;
  subjectId: string;
}

/** What a submission achieved. */
export interface Submission {
  accepted: number;
  /** ISO 8601. */
  submittedAt: string;
}

/** The most reports one submission carries, as the studio API accepts. */
const MAX_BATCH_REPORTS = 1000;

/** One sample of a metric from the catalogue. */
export function gauge(metric: MetricDefinition, value: number, dimensions: Record<string, string> = {}): Metric {
  return { name: metric.name, value, unit: metric.unit, dimensions };
}

/** The samples of a metric from the catalogue taken over an interval, summarised as one point. */
export function summary(metric: MetricDefinition, samples: number[], dimensions: Record<string, string> = {}): Metric {
  return { name: metric.name, summary: summarise(samples), unit: metric.unit, dimensions };
}

/** A summary of one series for each of `metrics`' series: its summaries merged, as of the newest. */
function mergedBySeries(metrics: PendingMetric[]): Outgoing[] {
  const series = Map.groupBy(metrics, metric => `${metric.subjectId ?? ''} ${seriesKey(metric.payload)}`);
  return [...series.values()].map((points): Outgoing => {
    const ordered = points.toSorted((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
    const newest = ordered.at(-1);
    if (newest === undefined || ordered.length === 1) return { report: points[0]!, covers: points };
    const { name, unit, dimensions } = newest.payload;
    const summary = mergeSummaries(ordered.map(point => summaryOf(point.payload)));
    return { report: { ...newest, payload: { name, unit, dimensions, summary } }, covers: points };
  });
}

/** Sends everything the agent reports to the studio API, as its device, in one batch a look. */
export class MetricReporter {
  private studio: Studio | undefined = undefined;
  /** The ask for the device under way, which every submission meanwhile waits on. */
  private asking: Promise<Studio> | undefined = undefined;
  private readonly sources = new Set<ReportSource>();
  private readonly cadence = new Cadence();
  /** The metrics the cadence has been shown. */
  private readonly shown = new WeakSet<PendingReport>();
  private timer: ReturnType<typeof setInterval> | undefined = undefined;
  /** The look under way: one that is still sending skips the looks it overlaps. */
  private looking: Promise<void> | undefined = undefined;
  /** When a batch was last accepted, in milliseconds since the epoch. */
  private lastSentAt = 0;

  constructor(private readonly config: AgentConfiguration) {}

  /** The subject the reports are about, once the studio API has said which device the agent is. */
  get subjectId(): string | null {
    return this.studio?.subjectId ?? null;
  }

  /** A queue of a monitor's own, sent with everything else; `listener` is told what became of its metrics. */
  queue(listener?: QueueListener): MetricQueue {
    const queue = new MetricQueue(listener);
    this.sources.add(queue);
    return queue;
  }

  /** Send what `source` holds with everything else, from now on. */
  add(source: ReportSource): void {
    this.sources.add(source);
  }

  /** Start looking at what there is to send, every report interval. */
  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.look(false), REPORT_INTERVAL_MS);
    this.timer.unref();
  }

  /** Stop looking, and send what is held one last time. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.looking;
    await this.look(true);
  }

  /** Look once, unless a look is under way. It never throws: a batch that fails is kept for the next. */
  private look(last: boolean): Promise<void> {
    if (this.looking === undefined) this.looking = this.send(last).finally(() => (this.looking = undefined));
    return this.looking;
  }

  /**
   * Show the cadence what is new, then send everything held if it is due (`outgoing`). A batch that fails is said to
   * every source, and kept by them for the next look.
   */
  private async send(last: boolean): Promise<void> {
    const now = Date.now();
    const held = [...this.sources].flatMap(source => source.held());
    const metrics = held.filter(report => report.kind === 'metric');
    const fresh = metrics.filter(metric => !this.shown.has(metric));
    for (const metric of fresh) this.shown.add(metric);
    await this.cadence.observe(fresh, this.subjectId, now);
    const outgoing = this.outgoing(held, metrics, now, last);
    if (outgoing.length === 0) return;
    try {
      await this.submit(outgoing);
      this.lastSentAt = now;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      for (const source of this.sources) source.failed(reason);
    }
  }

  /**
   * What to send of `held` at `now`, `metrics` being the metrics among it: nothing unless it is due, which it is at
   * once when `last`, when there is news or the journal has something, and otherwise once a quiet interval has passed
   * since the last batch, give or take half a look, so timer jitter never stretches it by a whole one. Then every
   * summary as it is while there is news, and otherwise one of each series.
   */
  private outgoing(held: PendingReport[], metrics: PendingMetric[], now: number, last: boolean): Outgoing[] {
    const news = this.cadence.news(now);
    const said = held.length > metrics.length;
    const quiet = now - this.lastSentAt >= QUIET_INTERVAL_MS - REPORT_INTERVAL_MS / 2;
    const due = last || news || said || quiet;
    if (!due) return [];
    const asIs = (report: PendingReport): Outgoing => ({ report, covers: [report] });
    const others = held.filter(report => report.kind !== 'metric').map(asIs);
    const measured = news ? metrics.map(asIs) : mergedBySeries(metrics);
    return [...others, ...measured];
  }

  /** Submit `outgoing` in batches the studio API accepts, telling the sources what was accepted. Throws if one fails. */
  private async submit(outgoing: Outgoing[]): Promise<void> {
    const studio = await this.connect();
    for (let from = 0; from < outgoing.length; from += MAX_BATCH_REPORTS) {
      const batch = outgoing.slice(from, from + MAX_BATCH_REPORTS);
      // SAFETY: each report keeps its kind's payload, and gains only the subject it was left without.
      const reports = batch.map(
        ({ report }) => ({ ...report, subjectId: report.subjectId ?? studio.subjectId }) as Report
      );
      const result = await studio.client.reports.submit.v1({ reports });
      if (result instanceof Error) throw result;
      const now = new Date();
      const sent = new Set(batch.flatMap(({ covers }) => covers));
      for (const source of this.sources)
        source.accepted(sent, { accepted: result.accepted, submittedAt: now.toISOString() });
    }
  }

  /** The studio API and the agent's device, asked for once, by whichever monitor submits first, and kept. */
  private async connect(): Promise<Studio> {
    if (this.studio !== undefined) return this.studio;
    // Monitors submitting meanwhile wait on the same ask; one that fails is asked again by the next submission.
    if (this.asking === undefined) this.asking = this.ask();
    try {
      return await this.asking;
    } finally {
      this.asking = undefined;
    }
  }

  /** Who the agent's device is, as the studio API says. */
  private async ask(): Promise<Studio> {
    const config = this.config;
    if (config.type === 'direct') throw new Error('A direct agent has no studio API to report to');
    const client = useStudio();
    await client.handshake();
    const device = await client.whoami.get.v1();
    if (device instanceof Error) throw device;
    const subjectId = deviceSubject(device.id);
    this.studio = { client, subjectId };
    return this.studio;
  }
}

/** One monitor's metrics, queued for the agent's reporter to send. */
export class MetricQueue implements ReportSource {
  private pending: PendingMetric[] = [];

  constructor(private readonly listener: QueueListener | undefined) {}

  /** Metrics queued but not yet accepted. */
  get queued(): number {
    return this.pending.length;
  }

  /**
   * Queue `metrics`, all observed at once and about `subjectId`, or the device without one. Drops the oldest beyond
   * what one submission carries.
   */
  queue(observedAt: string, metrics: Metric[], subjectId?: string): void {
    const queued = metrics.map((payload): PendingMetric => ({ kind: 'metric', observedAt, subjectId, payload }));
    this.pending = [...this.pending, ...queued].slice(-MAX_BATCH_REPORTS);
  }

  held(): PendingReport[] {
    return this.pending;
  }

  /** Keep only what wasn't sent, and say how many were; a clear meanwhile has dropped everything already. */
  accepted(sent: ReadonlySet<PendingReport>, { submittedAt }: Submission): void {
    const kept = this.pending.filter(metric => !sent.has(metric));
    const accepted = this.pending.length - kept.length;
    this.pending = kept;
    if (accepted > 0) this.listener?.accepted({ accepted, submittedAt });
  }

  failed(reason: string): void {
    if (this.pending.length > 0) this.listener?.failed(reason);
  }

  /** Drop what was not submitted. */
  clear(): void {
    this.pending = [];
  }
}

/** The agent's reporter. The agent supplies it on start; its monitors take their queues with `useMetricReporter()`. */
export const [withMetricReporter, useMetricReporter] = createStore<MetricReporter>('reports');
