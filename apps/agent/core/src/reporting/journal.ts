import type { LogRecord, Sink } from '@logtape/logtape';
import { createStore } from '@conservationtv/store';
import { z } from 'zod';
import type { MetricReporter, PendingReport } from './reporter.ts';

const FLUSH_MS = 5_000;

const MAX_PENDING = 500;

/** What an event says beyond its type: flat values, as the studio API stores them. */
export type EventData = Record<string, Flat>;

const REPORTED_LEVELS = new Set(['warning', 'error', 'fatal']);

interface Repeated {
  report: PendingLog;
  count: number;
}
type PendingLog = Extract<PendingReport, Record<'kind', 'log'>>;

const FlatSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
type Flat = z.output<typeof FlatSchema>;

type LogValue = LogRecord['properties'][string];

function flat(value: LogValue): Flat {
  const kept = FlatSchema.safeParse(value ?? null);
  if (kept.success) return kept.data;
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value).slice(0, 2_000);
  } catch {
    return String(value);
  }
}

function rendered(record: LogRecord): string {
  return record.message.map(part => String(flat(part))).join('');
}

function templateOf({ rawMessage }: LogRecord): string {
  return Array.isArray(rawMessage) ? rawMessage.join('{}') : String(rawMessage);
}

export class Journal {
  private pending: PendingReport[] = [];
  private readonly repeated = new Map<string, Repeated>();
  private timer: ReturnType<typeof setInterval> | undefined = undefined;
  private flushing: Promise<void> | undefined = undefined;

  constructor(private readonly reporter: MetricReporter) {}

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  event(type: string, data: EventData = {}, subjectId?: string): void {
    const now = new Date();
    this.add({ kind: 'event', subjectId, observedAt: now.toISOString(), payload: { type, data } });
  }

  readonly sink: Sink = record => {
    if (!REPORTED_LEVELS.has(record.level)) return;
    if (record.category.includes('journal')) return;
    const key = `${record.level} ${record.category.join('.')} ${templateOf(record)}`;
    const known = this.repeated.get(key);
    if (known !== undefined) {
      known.count++;
      known.report.payload.context = { ...known.report.payload.context, repeated: known.count };
      return;
    }
    const properties = Object.entries(record.properties).map(([name, value]) => [name, flat(value)]);
    const context = { ...Object.fromEntries(properties), logger: record.category.join('.') };
    const at = new Date(record.timestamp);
    const report: PendingLog = {
      kind: 'log',
      subjectId: undefined,
      observedAt: at.toISOString(),
      payload: { level: record.level, message: rendered(record).slice(0, 16_000), context }
    };
    this.repeated.set(key, { report, count: 1 });
    this.add(report);
  };

  /** Submit what is pending. A failure keeps it for the next time; it never throws. */
  flush(): Promise<void> {
    if (this.flushing === undefined) this.flushing = this.submit().finally(() => (this.flushing = undefined));
    return this.flushing;
  }

  /** Stop the timer, and submit what is pending one last time. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
  }

  private add(report: PendingReport): void {
    this.pending = [...this.pending, report].slice(-MAX_PENDING);
  }

  private async submit(): Promise<void> {
    if (this.pending.length === 0) return;
    const sent = new Set(this.pending);
    this.repeated.clear();
    try {
      await this.reporter.send([...sent]);
      this.pending = this.pending.filter(report => !sent.has(report));
    } catch {
      // Kept for the next submission. Not logged: a failing studio API would otherwise fill the journal with itself.
    }
  }
}

/** The agent's journal. The agent supplies it on start; its runtimes write to it with `useJournal()`. */
export const [withJournal, useJournal] = createStore<Journal>('journal');
