import { DurableObject, tracing } from 'cloudflare:workers';
import { workerEnvironment } from '../env/bindings.ts';
import { useEnvironment, withEnvironment } from '../env/env.ts';
import { syncOrganisationShows } from '../shows/pokes.ts';
import type { OpinionUpdate } from './judge.ts';
import { type Changed, expire, nextExpiry, takeOpinions } from './states.ts';

// One organisation's health: an object per organisation, named by its ID, through which its reporters' opinions reach
// Postgres (src/health/states.ts), and the clock health otherwise lacks. Reporters' objects (src/health/reporter-host.ts)
// send it the opinions that are news; it writes them, and the states they combine to, one batch at a time. Postgres is
// all there is of health: the object keeps only when it next has something to do.
//
// Its alarm wakes when the next opinion lapses, so a reporter that stops reporting (an agent that died, and
// everything it reported about) is noticed when it does, not when someone next reads. Whenever a state's health or
// activity changes, or a subject goes quiet or comes back, the organisation's shows are poked (src/shows/pokes.ts),
// since a show's cards are chosen by its streams' states.
//
// Writing opinions and noticing lapses are taken in turn, one at a time, so states are combined in the order opinions
// came. Poking shows, which waits on other objects, is not: it runs beside the turns, so it never holds up the
// organisation's reports. Each runs in an environment of its own, on a connection of its own.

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
  /** Whether the shows are being poked, and whether something changed meanwhile, so they are poked once more. */
  private poking = false;
  private pokeAgain = false;

  /** Take a reporter's opinions that are news (src/health/judge.ts). Throws when they couldn't be written. */
  async opinions(reporterId: string, updates: OpinionUpdate[]): Promise<void> {
    await this.inTurn(async organisationId => {
      const now = this.now();
      const changed = await takeOpinions(organisationId, reporterId, updates, now);
      this.react(organisationId, changed);
      await this.dueBy(KEYS.nextExpiry, Math.min(...updates.map(update => update.opinion.expiresAt.getTime())));
    });
  }

  /** The alarm: notice what has lapsed, in turn. */
  async alarm(): Promise<void> {
    await this.inTurn(organisationId => this.lookForLapses(organisationId, this.now()));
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

  /** What follows a change: the shows poked. */
  private react(organisationId: string, changed: Changed) {
    if (!changed.transitioned && !changed.freshness) return;
    this.pokeShows(organisationId);
  }

  /** Sync the organisation's shows beside the turns; while they are being synced, once more after. */
  private pokeShows(organisationId: string) {
    if (this.poking) {
      this.pokeAgain = true;
      return;
    }
    this.poking = true;
    const poke = async () => {
      try {
        do {
          this.pokeAgain = false;
          await this.inOwnEnvironment(() => syncOrganisationShows(organisationId));
        } while (this.pokeAgain);
      } finally {
        this.poking = false;
      }
    };
    this.ctx.waitUntil(poke());
  }

  private now() {
    return new Date(useEnvironment().clock());
  }

  /** Have `key` due by `due`, unless it already is sooner. */
  private async dueBy(key: string, due: number) {
    const current = await this.ctx.storage.get<number>(key);
    if (current === undefined || current > due) await this.ctx.storage.put(key, due);
  }

  /** Set the alarm for the next lapse; none when nothing is due to lapse. */
  private async schedule() {
    const next = await this.ctx.storage.get<number>(KEYS.nextExpiry);
    if (next === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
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
   * ID, then set the alarm for what is next. Undefined when the object doesn't know which organisation it is.
   */
  private inTurn<Result>(step: (organisationId: string) => Promise<Result>): Promise<Result | undefined> {
    const run = this.turn.then(async () => {
      const organisationId = await this.organisationId();
      if (organisationId === undefined) return undefined;
      try {
        return await this.inOwnEnvironment(() => step(organisationId));
      } finally {
        await this.schedule();
      }
    });
    this.turn = run.catch(() => undefined);
    return run;
  }

  /**
   * Which organisation this object is: the name it was reached by, kept so it is known when the runtime does not say,
   * as in an alarm it may not. The first time, lapses are looked for from then on.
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
