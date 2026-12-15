import { DurableObject, tracing } from 'cloudflare:workers';
import { workerEnvironment } from '../env/bindings.ts';
import { useEnvironment, withEnvironment } from '../env/env.ts';
import { hydrateReporter, type JudgedBatch, judgeBatch, markSent, type Reporter } from './judge.ts';
import { createReporterTables, keepBatch, loadReporter, pruneBatches, saveReporter } from './reporter-storage.ts';

// One reporter's health (src/health/judge.ts): an object per reporting device, named by its ID, which judges each
// batch the device reports from the points it keeps of the device's own series, and sends what is news to the
// organisation's object (src/health/organisation-host.ts). Batches are judged one at a time, in the order they arrive,
// so the opinion each is formed from is always the last; the reporter's batches never wait on another's. What it keeps
// is a working copy, held in memory while the object is and stored a batch at a time (src/health/reporter-storage.ts):
// the points are stored in Postgres before it is handed them (src/reports/ingest.ts), and the opinions it sends are
// kept there by the organisation's object, so an object with nothing stored starts from those.

export class ReporterHost extends DurableObject<Env> {
  /** The batch being judged, which the next waits for. */
  private turn: Promise<unknown> = Promise.resolve();

  /** What it judges from, once loaded: from its storage, or from Postgres when that has nothing. */
  private reporter: Reporter | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    createReporterTables(ctx.storage.sql);
  }

  /**
   * Judge a batch just stored, and hand what is news to its organisation's object. Rejects only when it couldn't be
   * judged (the topology couldn't be read, or the organisation's object couldn't be reached): the batch stays stored,
   * and the next batch is judged as ever.
   */
  judge(batch: JudgedBatch): Promise<void> {
    const run = this.turn.then(() => this.judgeNow(batch));
    this.turn = run.catch(() => undefined);
    return run;
  }

  private async judgeNow(batch: JudgedBatch): Promise<void> {
    const { exports } = this.ctx;
    const context = { exports, waitUntil: (task: Promise<unknown>) => this.ctx.waitUntil(task), tracing };
    const { environment, close } = workerEnvironment(this.env, context);
    try {
      await withEnvironment(environment, async () => {
        const now = useEnvironment().clock();
        const sql = this.ctx.storage.sql;
        const reporter = await this.reporterFor(batch, now);
        keepBatch(sql, batch.points);
        pruneBatches(sql, now);
        const updates = await judgeBatch(reporter, batch, now);
        try {
          if (updates.length === 0) return;
          const organisation = environment.health.organisation(batch.organisationId);
          await organisation.opinions(batch.reporterId, updates);
          markSent(reporter, updates);
        } finally {
          // What was judged is stored whether or not it reached the organisation's object; what didn't is sent again.
          saveReporter(sql, reporter);
        }
      });
    } finally {
      await close();
    }
  }

  /** What it judges from: held, or loaded from its storage, or from Postgres when that has nothing, and then stored. */
  private async reporterFor(batch: JudgedBatch, now: number): Promise<Reporter> {
    if (this.reporter !== undefined) return this.reporter;
    const sql = this.ctx.storage.sql;
    const stored = loadReporter(sql);
    if (stored !== undefined) {
      this.reporter = stored;
      return stored;
    }
    const { reporter, points } = await hydrateReporter(batch.organisationId, batch.reporterId, now);
    keepBatch(sql, points);
    this.reporter = reporter;
    return reporter;
  }
}
