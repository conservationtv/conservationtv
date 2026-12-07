import { BehaviorSubject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Controller, type Convergence, type SystemSpec, controller, converge } from '../src/index.ts';
import {
  type AppSpec,
  AppSpecSchema,
  type Changes,
  HeldMutator,
  type Running,
  app,
  changes,
  revisionFor,
  seeded
} from './harness.ts';

afterEach(() => {
  vi.useRealTimers();
});

const KEYS = ['web', 'db', 'cache'] as const;
type Key = (typeof KEYS)[number];
type Chaos = Record<Key, Controller<typeof AppSpecSchema, Running>>;
const SEEDS = Array.from({ length: Number(process.env.CHAOS_SEEDS ?? 60) }, (_, index) => index + 1);
const LIVES = 5;
const OPERATIONS = 15;

interface Life {
  id: number;
  stopped: boolean;
  killed: boolean;
  open: Set<() => void>;
  statuses: Map<Key, BehaviorSubject<Running>>;
}

interface Change {
  life: Life;
  settled: boolean;
}

class World {
  readonly running = new Map<Key, AppSpec | undefined>();
  readonly violations: string[] = [];
  private readonly inFlight = new Map<Key, number>();

  enter(key: Key, life: Life): void {
    if (life.stopped) this.violations.push(`life ${life.id} called ${key} after it stopped`);
    const count = (this.inFlight.get(key) ?? 0) + 1;
    this.inFlight.set(key, count);
    if (count > 1) this.violations.push(`${key} had ${count} calls at once`);
  }

  leave(key: Key): void {
    this.inFlight.set(key, (this.inFlight.get(key) ?? 1) - 1);
  }

  busy(key: Key): boolean {
    return (this.inFlight.get(key) ?? 0) > 0;
  }
}

function never(): Promise<void> {
  return new Promise(() => undefined);
}

function chaotic(world: World, key: Key, life: Life, next: () => number): Chaos[Key] {
  const ignoresAbort = next() < 0.3;
  const throwsOnDispose = next() < 0.1;
  const status = new BehaviorSubject<Running>({ spec: world.running.get(key) });
  life.statuses.set(key, status);
  const call = (spec: AppSpec | undefined, signal: AbortSignal): Promise<void> => {
    if (life.killed) return never();
    if (spec !== undefined && !AppSpecSchema.safeParse(spec).success)
      world.violations.push(`${key} was sent an invalid spec`);
    world.enter(key, life);
    let left = false;
    const leave = (): void => {
      if (left) return;
      left = true;
      life.open.delete(leave);
      world.leave(key);
    };
    life.open.add(leave);
    const roll = next();
    if (roll < 0.1) {
      leave();
      throw new Error('threw before returning');
    }
    const fails = roll < 0.35;
    const latency = next() < 0.1 ? 5_000 : Math.floor(next() * 30);
    return new Promise((resolve, reject) => {
      const finish = (error: Error | undefined): void => {
        if (left || life.killed) return;
        leave();
        if (error === undefined) resolve();
        else reject(error);
      };
      const timeout = setTimeout(() => {
        if (life.killed) return;
        if (fails) return finish(new Error('rejected later'));
        world.running.set(key, spec);
        status.next({ spec });
        finish(undefined);
      }, latency);
      if (ignoresAbort) return;
      const abort = (): void => {
        clearTimeout(timeout);
        finish(new Error('aborted'));
      };
      signal.addEventListener('abort', abort, { once: true });
    });
  };
  return controller({
    spec: AppSpecSchema,
    status,
    execute: (spec, signal) => call(spec, signal),
    finalize: signal => call(undefined, signal),
    dispose: () => {
      if (world.busy(key)) world.violations.push(`life ${life.id} disposed ${key} while a call was still running`);
      if (throwsOnDispose) throw new Error('dispose failed');
    }
  });
}

async function withTime<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  const mark = (): void => {
    settled = true;
  };
  promise.then(mark, mark);
  for (let waited = 0; !settled && waited < 60 * 60 * 1000; waited += 100) await vi.advanceTimersByTimeAsync(100);
  if (!settled) throw new Error('Never settled');
  return promise;
}

async function stop(system: Convergence<Chaos>): Promise<void> {
  try {
    await withTime(system.stop());
  } catch (error) {
    if (!(error instanceof AggregateError)) throw error;
  }
}

class Run {
  readonly world = new World();
  readonly changes: Change[] = [];
  saved: SystemSpec<Chaos> = {};

  constructor(readonly next: () => number) {}

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }

  track(life: Life, promise: Promise<void>): void {
    const change: Change = { life, settled: false };
    this.changes.push(change);
    const mark = (): void => {
      change.settled = true;
    };
    promise.then(mark, mark);
  }
}

interface Started {
  system: Convergence<Chaos>;
  api: Changes<Chaos>;
  quiet(): void;
}

describe('chaos', () => {
  it.each(SEEDS)('seed %i: survives kills, interruptions, failures and misbehaving mutators', async seed => {
    vi.useFakeTimers();
    const run = new Run(seeded(seed));

    for (let id = 1; id < LIVES; id++) await live(run, id);
    await judge(run, LIVES);

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(run.world.violations).toEqual([]);
    const unsettled = run.changes.filter(change => !change.life.killed && !change.settled);
    expect(unsettled).toEqual([]);
  });
});

async function start(run: Run, life: Life, last: boolean): Promise<Started | undefined> {
  const { world, next } = run;
  const controllers = {
    web: chaotic(world, 'web', life, next),
    db: chaotic(world, 'db', life, next),
    cache: chaotic(world, 'cache', life, next)
  };
  const unreadable = !last && next() < 0.1;
  const restore = async (): Promise<SystemSpec<Chaos>> => {
    if (unreadable) throw new Error('disk unreadable');
    return run.saved;
  };
  // A dead process never finishes a write. Otherwise the disk takes its time, then fails or saves.
  const sink = async (spec: SystemSpec<Chaos>): Promise<void> => {
    if (life.killed) return never();
    const latency = next() < 0.1 ? 5_000 : Math.floor(next() * 20);
    await new Promise(resolve => setTimeout(resolve, latency));
    if (life.killed) return never();
    if (life.stopped) world.violations.push(`life ${life.id} persisted after it stopped`);
    const unknown = Object.keys(spec).filter(key => !KEYS.some(known => known === key));
    if (unknown.length > 0) world.violations.push(`life ${life.id} persisted unknown keys ${unknown}`);
    if (next() < 0.2) throw new Error('disk full');
    run.saved = spec;
  };

  let looping = true;
  const broken = !last && next() < 0.1;
  const held = new HeldMutator<Chaos>(context => {
    const spin = async (): Promise<void> => {
      for (let turn = 0; looping && !context.signal.aborted; turn++) {
        const flip = app(7 + (turn % 2));
        await context
          .update(draft => {
            draft.cache = flip;
          })
          .catch(() => undefined);
        await new Promise(resolve => setTimeout(resolve, 3));
      }
    };
    const strike = (): void => {
      const version = Math.floor(next() * 4);
      const striking = context.update(draft => {
        draft.db = app(version);
      });
      run.track(life, striking);
      if (next() < 0.8) setTimeout(strike, Math.floor(next() * 200));
    };
    strike();
    if (broken) throw new Error('mutator failed to start');
    return spin();
  });
  const quiet = (): void => {
    looping = false;
  };

  const system = await withTime(converge({ controllers, sink, restore, mutator: held.run })).catch(() => undefined);
  const { context } = held;
  if (system === undefined || context === undefined) {
    quiet();
    return undefined;
  }
  return { system, api: changes(context), quiet };
}

async function change(run: Run, life: Life, api: Changes<Chaos>, operations: number): Promise<void> {
  for (let operation = 0; operation < operations; operation++) {
    const key = run.pick(KEYS);
    run.track(life, randomChange(api, key, run.next));
    if (run.next() < 0.5) await vi.advanceTimersByTimeAsync(Math.floor(run.next() * 40));
  }
}

async function live(run: Run, id: number): Promise<void> {
  const life: Life = { id, stopped: false, killed: false, open: new Set(), statuses: new Map() };
  const started = await start(run, life, false);
  if (started === undefined) {
    life.stopped = true;
    return;
  }
  if (run.next() < 0.2) {
    const key = run.pick(KEYS);
    setTimeout(() => life.statuses.get(key)?.error(new Error('status broke')), Math.floor(run.next() * 100));
  }
  await change(run, life, started.api, Math.floor(run.next() * OPERATIONS));
  await vi.advanceTimersByTimeAsync(Math.floor(run.next() * 50));
  started.quiet();
  if (run.next() < 0.4) {
    life.killed = true;
    for (const leave of life.open) leave();
    return;
  }
  await stop(started.system);
  life.stopped = true;
}

async function judge(run: Run, id: number): Promise<void> {
  const life: Life = { id, stopped: false, killed: false, open: new Set(), statuses: new Map() };
  const started = await start(run, life, true);
  if (started === undefined) throw new Error('The last life failed to start');
  const { system } = started;
  await change(run, life, started.api, OPERATIONS);
  started.quiet();
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

  const status = await system.status();
  expect(run.world.violations).toEqual([]);
  expect(system.spec()).toEqual(run.saved);
  for (const key of KEYS) {
    expect(run.world.running.get(key), `${key} runs what storage says`).toEqual(run.saved[key]);
    expect(status[key].apply, `${key} reports it applied`).toEqual({
      state: 'applied',
      revision: revisionFor(run.saved[key])
    });
  }
  await stop(system);
  life.stopped = true;
}

function randomChange(api: Changes<Chaos>, key: Key, next: () => number): Promise<void> {
  const roll = next();
  const version = Math.floor(next() * 4);
  if (roll < 0.55) return api.set(key, app(version));
  if (roll < 0.75) return api.remove(key);
  if (roll < 0.85) return api.replace({ web: app(version) });
  if (roll < 0.93) return api.set(key, { image: 'app', version: 1.5 });
  return api.replace(withGhost());
}

function withGhost(): SystemSpec<Chaos> {
  const spec = { web: app(1), ghost: app(1) };
  return spec;
}
