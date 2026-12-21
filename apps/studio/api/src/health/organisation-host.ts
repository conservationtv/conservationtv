import { deviceSubject } from '@conservationtv/reports';
import { DurableObject, tracing } from 'cloudflare:workers';
import { workerEnvironment } from '../env/bindings.ts';
import { useEnvironment, withEnvironment } from '../env/env.ts';
import type { OpinionUpdate } from './judge.ts';
import { type Changed, expire, lapse, nextExpiry, takeOpinions } from './states.ts';

// One organisation's health: an object per organisation, named by its ID, through which its reporters' opinions reach
// Postgres (src/health/states.ts). Reporters' objects (src/health/reporter-host.ts) send it the opinions that are
// news; it writes them, and the states they combine to, one batch at a time. Postgres is all there is of health: the
// object keeps only when the next opinion lapses.
//
// An agent's opinions hold for as long as the organisation's controller hears the agent (src/control/host.ts), which
// tells this object when it stops (`gone`): everything the agent said ends then, as of when it was last heard, rather
// than minutes later when its opinions would have lapsed unrenewed. A reporter's object says likewise of the subjects
// its device has stopped reporting about (`retired`). An opinion still lapses by itself when neither happens (a
// reporter that is no agent, a controller that could not be reached), which is noticed the next time this object has
// anything to do: opinions arriving, or the controller's tick (`look`). It sets no alarm: readers work out staleness
// from each state's expiry whenever they read, so what waits on this object is only combining again and telling.
//
// Whenever a state's health or activity changes, or a subject goes quiet or comes back, the organisation's controller
// is told, which has its shows look again, since a show's cards are chosen by its streams' states, and tells everyone
// watching.
//
// Writing opinions and noticing lapses are taken in turn, one at a time, so states are combined in the order opinions
// came. Telling the controller, which waits on another object, is not: it runs beside the turns, so it never holds up
// the organisation's reports. Each runs in an environment of its own, on a connection of its own.

/** How soon to look for lapses again after failing to. */
const EXPIRY_RETRY_MS = 15_000;

/** What the object keeps, by key. */
const KEYS = {
  /** The organisation's ID, for whenever the runtime does not say which object this is. */
  organisationId: 'organisationId',
  /** Up to when lapsed opinions have been noticed. */
  lookedUntil: 'lookedUntil',
  /** When the next opinion lapses, or a little after a failure to look. */
  nextExpiry: 'nextExpiry'
} as const;

export class OrganisationHealthHost extends DurableObject<Env> {
  /** What is being done in turn, which the next waits for. */
  private turn: Promise<unknown> = Promise.resolve();

  /** Take a reporter's opinions that are news (src/health/judge.ts). Throws when they couldn't be written. */
  async opinions(reporterId: string, updates: OpinionUpdate[]): Promise<void> {
    await this.inTurn(async organisationId => {
      const now = this.now();
      await this.lookIfDue(organisationId, now);
      const changed = await takeOpinions(organisationId, reporterId, updates, now);
      this.react(organisationId, changed);
      await this.dueBy(KEYS.nextExpiry, Math.min(...updates.map(update => update.opinion.expiresAt.getTime())));
    });
  }

  /** The reporter stopped reporting about `subjectIds`: its opinions of them end now. */
  async retired(reporterId: string, subjectIds: string[]): Promise<void> {
    await this.inTurn(async organisationId => {
      const now = this.now();
      const changed = await lapse(organisationId, reporterId, subjectIds, now, now);
      this.react(organisationId, changed);
    });
  }

  /**
   * The device has gone, unheard by the controller since `since`: everything it said as a reporter ends then, and its
   * object forgets what it sent, so whatever it next reports is news.
   */
  async gone(deviceId: string, since: number): Promise<void> {
    await this.inTurn(async organisationId => {
      const now = this.now();
      const at = new Date(Math.min(since, now.getTime()));
      const changed = await lapse(organisationId, deviceSubject(deviceId), undefined, at, now);
      this.react(organisationId, changed);
    });
    const reporter = this.ctx.exports.ReporterHost.getByName(deviceId);
    await reporter.forget();
  }

  /** Notice what has lapsed by itself, if anything was due to: the controller's tick. */
  async look(): Promise<void> {
    await this.inTurn(organisationId => this.lookIfDue(organisationId, this.now()));
  }

  /** An alarm set before this object stopped setting them: look once. None is set again. */
  async alarm(): Promise<void> {
    await this.look();
  }

  private async lookIfDue(organisationId: string, now: Date) {
    const next = await this.ctx.storage.get<number>(KEYS.nextExpiry);
    if (next !== undefined && next <= now.getTime()) await this.lookForLapses(organisationId, now);
  }

  /** Notice the opinions that lapsed since last looked, act on what that changed, and find when the next one does. */
  private async lookForLapses(organisationId: string, now: Date) {
    const since = (await this.ctx.storage.get<number>(KEYS.lookedUntil)) ?? now.getTime();
    try {
      const changed = await expire(organisationId, new Date(since), now);
      await this.ctx.storage.put(KEYS.lookedUntil, now.getTime());
      this.react(organisationId, changed);
      const next = await nextExpiry(organisationId, now);
      if (next === undefined) await this.ctx.storage.delete(KEYS.nextExpiry);
      else await this.ctx.storage.put(KEYS.nextExpiry, next);
    } catch (error) {
      // Nothing was taken as noticed: look again in a little while, not at once and again and again.
      console.warn(JSON.stringify({ event: 'health_expiry_failed', organisationId, cause: String(error) }));
      await this.ctx.storage.put(KEYS.nextExpiry, now.getTime() + EXPIRY_RETRY_MS);
    }
  }

  /**
   * What follows a change: the organisation's controller is told (src/control/host.ts), which has its shows look
   * again and tells everyone watching. Beside the turns, so it never holds up the organisation's reports; a failure is logged, and the next change
   * tells it again.
   */
  private react(organisationId: string, changed: Changed) {
    if (!changed.transitioned && !changed.freshness) return;
    this.ctx.waitUntil(this.tellController(organisationId));
  }

  private async tellController(organisationId: string) {
    const controller = this.ctx.exports.OrganisationControlHost.getByName(organisationId);
    try {
      await controller.healthChanged();
    } catch (error) {
      console.warn(JSON.stringify({ event: 'health_change_untold', organisationId, cause: String(error) }));
    }
  }

  private now() {
    return new Date(useEnvironment().clock());
  }

  /** Have `key` due by `due`, unless it already is sooner. */
  private async dueBy(key: string, due: number) {
    const current = await this.ctx.storage.get<number>(key);
    if (current === undefined || current > due) await this.ctx.storage.put(key, due);
  }

  /** An environment of the object's own, with its own connection, for one piece of work. */
  private environment() {
    const { exports } = this.ctx;
    const context = { exports, waitUntil: (task: Promise<unknown>) => this.ctx.waitUntil(task), tracing };
    return workerEnvironment(this.env, context);
  }

  /** Run `step` in an environment of its own: beside whatever is being done in turn, unless called from a turn. */
  private async inOwnEnvironment<Result>(step: () => Promise<Result>): Promise<Result> {
    const { environment, close } = this.environment();
    try {
      return await withEnvironment(environment, step);
    } finally {
      await close();
    }
  }

  /**
   * Run `step` once everything before it in turn has finished, in an environment of its own, with the organisation's
   * ID. Undefined when the object doesn't know which organisation it is.
   */
  private inTurn<Result>(step: (organisationId: string) => Promise<Result>): Promise<Result | undefined> {
    const run = this.turn.then(async () => {
      const organisationId = await this.organisationId();
      if (organisationId === undefined) return undefined;
      return this.inOwnEnvironment(() => step(organisationId));
    });
    this.turn = run.catch(() => undefined);
    return run;
  }

  /**
   * Which organisation this object is: the name it was reached by, kept so it is known when the runtime does not say.
   * The first time, lapses are looked for from then on.
   */
  private async organisationId(): Promise<string | undefined> {
    const name = this.ctx.id.name;
    if (name === undefined) return this.ctx.storage.get<string>(KEYS.organisationId);
    const kept = await this.ctx.storage.get<string>(KEYS.organisationId);
    if (kept !== name) await this.ctx.storage.put(KEYS.organisationId, name);
    if ((await this.ctx.storage.get<number>(KEYS.lookedUntil)) === undefined)
      await this.ctx.storage.put(KEYS.lookedUntil, Date.now());
    return name;
  }
}
