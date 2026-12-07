import { DurableObject, tracing } from 'cloudflare:workers';
import { checkAlerts } from '../alerts/watch.ts';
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
// everything it reported about) is noticed when it does, not when someone next reads; and when the organisation's
// alerts are next due a check (src/alerts/watch.ts). Whenever a state's health or activity changes, or a subject goes
// quiet or comes back, the organisation's shows are poked (src/shows/pokes.ts), since a show's cards are chosen by
// its streams' states, and its alerts are checked a moment later, so a burst of changes is one check.
//
// Writing opinions and noticing lapses are taken in turn, one at a time, so states are combined in the order opinions
// came. Poking shows and checking alerts, which wait on other objects and on destinations, are not: an alert check
// runs from the alarm beside the turns, so a slow webhook never holds up the organisation's reports. Each runs in an
// environment of its own, on a connection of its own.

/** How soon after a change the alerts are checked: long enough for the rest of a burst to arrive. */
const CHECK_DELAY_MS = 2_000;
/** How soon to look for lapses again after failing to. */
const EXPIRY_RETRY_MS = 15_000;
/** How soon to check the alerts again after a check failed. */
const ALERTS_RETRY_MS = 30_000;
/** How long a running check holds the alerts' due time: a check cut off is run again after it. */
const CHECK_LEASE_MS = 5 * 60_000;

/** What the object keeps, by key. */
const KEYS = {
  /** The organisation's ID, for whenever the runtime does not say which object this is. */
  organisationId: 'organisationId',
  /** Up to when lapsed opinions have been noticed. */
  lookedUntil: 'lookedUntil',
  /** When the next opinion lapses, or a little after a failure to look. */
  nextExpiry: 'nextExpiry',
  /** When the alerts are next due a check. */
  alertsDue: 'alertsDue'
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
      await this.react(organisationId, changed, now);
      await this.dueBy(KEYS.nextExpiry, Math.min(...updates.map(update => update.opinion.expiresAt.getTime())));
    });
  }

  /** Check the organisation's alerts soon: a destination changed (src/alerts/pokes.ts). */
  async checkAlerts(): Promise<void> {
    await this.inTurn(async () => {
      await this.dueBy(KEYS.alertsDue, this.now().getTime() + CHECK_DELAY_MS);
    });
  }

  /** The alarm: notice what has lapsed, in turn, then check the alerts if they are due, beside the turns. */
  async alarm(): Promise<void> {
    const lease = await this.inTurn(async organisationId => {
      const now = this.now();
      await this.lookForLapses(organisationId, now);
      const due = await this.ctx.storage.get<number>(KEYS.alertsDue);
      if (due === undefined || due > now.getTime()) return undefined;
      const held = now.getTime() + CHECK_LEASE_MS;
      await this.ctx.storage.put(KEYS.alertsDue, held);
      return { organisationId, held };
    });
    if (lease === undefined) return;
    const { organisationId, held } = lease;
    const again = await this.inOwnEnvironment(async () => {
      try {
        return (await checkAlerts(organisationId)).again;
      } catch (error) {
        console.warn(JSON.stringify({ event: 'alerts_check_failed', organisationId, cause: String(error) }));
        return useEnvironment().clock() + ALERTS_RETRY_MS;
      }
    });
    await this.inTurn(async () => {
      // Something asked for a check while this one ran: that stands, unless this one wants the next sooner.
      const current = await this.ctx.storage.get<number>(KEYS.alertsDue);
      const asked = current !== undefined && current !== held ? current : undefined;
      const next = [asked, again].filter(time => time !== undefined);
      if (next.length === 0) await this.ctx.storage.delete(KEYS.alertsDue);
      else await this.ctx.storage.put(KEYS.alertsDue, Math.min(...next));
    });
  }

  /** Notice the opinions that lapsed since last looked, act on what that changed, and find when the next one does. */
  private async lookForLapses(organisationId: string, now: Date) {
    const since = (await this.ctx.storage.get<number>(KEYS.lookedUntil)) ?? now.getTime();
    try {
      const changed = await expire(organisationId, new Date(since), now);
      await this.ctx.storage.put(KEYS.lookedUntil, now.getTime());
      await this.react(organisationId, changed, now);
      const next = await nextExpiry(organisationId, now);
      if (next === undefined) await this.ctx.storage.delete(KEYS.nextExpiry);
      else await this.ctx.storage.put(KEYS.nextExpiry, next);
    } catch (error) {
      // Nothing was taken as noticed: look again in a little while, not at once and again and again.
      console.warn(JSON.stringify({ event: 'health_expiry_failed', organisationId, cause: String(error) }));
      await this.ctx.storage.put(KEYS.nextExpiry, now.getTime() + EXPIRY_RETRY_MS);
    }
  }

  /** What follows a change: the shows poked, and the alerts checked soon. */
  private async react(organisationId: string, changed: Changed, now: Date) {
    if (!changed.transitioned && !changed.freshness) return;
    this.pokeShows(organisationId);
    await this.dueBy(KEYS.alertsDue, now.getTime() + CHECK_DELAY_MS);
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

  /** Set the alarm for the next lapse or alerts check, whichever is sooner; none when neither is due. */
  private async schedule() {
    const times = await this.ctx.storage.get<number>([KEYS.nextExpiry, KEYS.alertsDue]);
    const next = [...times.values()].filter(time => time !== undefined);
    if (next.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...next));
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
