import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Apply } from '../src/index.ts';
import { FakeRuntime, app, flush, revisionFor, succeedAfter, until, started } from './harness.ts';

afterEach(() => {
  vi.useRealTimers();
});

async function booted(web: FakeRuntime) {
  const system = await started({ controllers: { web: web.controller } });
  const boot = await web.next();
  boot.succeed();
  return system;
}

describe('specs arriving faster than they apply', () => {
  // Web is told to run v1. The runtime is slow, and it ignores aborts, so it keeps going. While it works, someone
  // sets v2 and then v3. The system aborts v1, but has to wait for it to finish. When it does, v2 is already out
  // of date, so the system skips it and goes straight to v3. The runtime only ever sees v1 then v3, one at a time.
  it('skips the specs that arrive while an apply is busy: only the latest runs after it', async () => {
    const web = new FakeRuntime(false);
    const system = await booted(web);

    await system.set('web', app(1));
    const first = await web.next();
    await system.set('web', app(2));
    await system.set('web', app(3));

    expect(first.signal.aborted).toBe(true);
    first.succeed();
    const latest = await web.next();
    expect(latest.spec).toEqual(app(3));
    latest.succeed();

    await until(system, s => s.web.apply.state === 'applied');
    expect(web.history).toEqual([undefined, 1, 3]);
    expect(web.maxInFlight).toBe(1);
    system.stop();
  });

  it('waits for a runtime that ignores the abort, so a superseded apply can never land after the latest', async () => {
    const web = new FakeRuntime(false);
    const system = await booted(web);
    const applies: Apply[] = [];
    const recording = system.status$.subscribe(s => applies.push(s.web.apply));

    await system.set('web', app(1));
    const stale = await web.next();
    await system.set('web', app(2));
    await flush();

    expect(stale.signal.aborted).toBe(true);
    expect(web.waiting).toBe(0);

    stale.succeed();
    const latest = await web.next();
    expect(latest.spec).toEqual(app(2));
    latest.succeed();
    await until(system, s => s.web.apply.state === 'applied' && s.web.apply.revision === revisionFor(app(2)));

    expect(applies).not.toContainEqual({ state: 'applied', revision: revisionFor(app(1)) });
    expect(web.maxInFlight).toBe(1);
    recording.unsubscribe();
    system.stop();
  });

  it('finalizes a key removed mid-apply only once the apply has settled', async () => {
    const web = new FakeRuntime(false);
    const system = await booted(web);

    await system.set('web', app(1));
    const executing = await web.next();
    await system.remove('web');
    await flush();
    expect(web.waiting).toBe(0);

    executing.succeed();
    const finalize = await web.next();
    expect(finalize.kind).toBe('finalize');
    finalize.succeed();

    const status = await until(system, s => s.web.apply.state === 'applied' && s.web.apply.revision === null);
    expect(status.web.runtime.spec).toBeUndefined();
    system.stop();
  });
});

describe('concurrent mutations', () => {
  it('keeps every one, in the order they were made, even when they all land in the same tick', async () => {
    const web = new FakeRuntime(true, succeedAfter(0));
    const db = new FakeRuntime(true, succeedAfter(0));
    const persisted: string[] = [];
    let writing = 0;
    let overlapped = false;
    const sink = async () => {
      writing++;
      overlapped ||= writing > 1;
      await new Promise(resolve => setTimeout(resolve, 5));
      persisted.push('write');
      writing--;
    };
    const system = await started({ controllers: { web: web.controller, db: db.controller }, sink });

    await Promise.all([
      system.set('web', app(1)),
      system.set('db', app(1)),
      system.set('web', app(2)),
      system.remove('db'),
      system.set('db', app(9))
    ]);

    const status = await until(
      system,
      s =>
        s.web.apply.revision === revisionFor(app(2)) &&
        s.db.apply.revision === revisionFor(app(9)) &&
        s.web.apply.state === 'applied' &&
        s.db.apply.state === 'applied'
    );
    expect(status.web.runtime.spec).toEqual(app(2));
    expect(status.db.runtime.spec).toEqual(app(9));
    expect(persisted).toHaveLength(5);
    expect(overlapped).toBe(false);
    system.stop();
  });

  it('does not re-apply a spec that is the same, however its fields are ordered', async () => {
    const web = new FakeRuntime(true, succeedAfter(0));
    const db = new FakeRuntime(true, succeedAfter(0));
    const system = await started({ controllers: { web: web.controller, db: db.controller } });
    await system.replace({ web: { image: 'app', version: 1 }, db: app(1) });
    await until(system, s => s.web.apply.state === 'applied' && s.db.apply.revision === revisionFor(app(1)));
    const before = web.calls.length;

    await system.set('web', { version: 1, image: 'app' });
    await system.set('db', app(2));
    await until(system, s => s.db.apply.state === 'applied' && s.db.apply.revision === revisionFor(app(2)));

    expect(web.calls).toHaveLength(before);
    system.stop();
  });
});

describe('keys are independent', () => {
  it('a key stuck applying does not hold up the others', async () => {
    const slow = new FakeRuntime();
    const fast = new FakeRuntime(true, succeedAfter(0));
    const system = await started({ controllers: { slow: slow.controller, fast: fast.controller } });

    await system.replace({ slow: app(1), fast: app(1) });
    const status = await until(system, s => s.fast.apply.state === 'applied' && s.fast.apply.revision !== null);

    expect(status.slow.apply.state).toBe('applying');
    expect(status.fast.runtime.spec).toEqual(app(1));
    system.stop();
  });
});

describe('failures', () => {
  it('retries with a growing backoff, reporting each failure, until the runtime accepts', async () => {
    vi.useFakeTimers();
    const web = new FakeRuntime();
    const system = await booted(web);
    await system.set('web', app(1));

    const first = await web.next();
    first.fail('image pull failed');
    const failed = await until(system, s => s.web.apply.state === 'failed');
    expect(failed.web.apply).toMatchObject({ state: 'failed', error: 'image pull failed', attempt: 1 });

    await vi.advanceTimersByTimeAsync(999);
    expect(web.waiting).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const second = await web.next();
    second.fail('image pull failed');
    await until(system, s => s.web.apply.state === 'failed' && s.web.apply.attempt === 2);

    await vi.advanceTimersByTimeAsync(1999);
    expect(web.waiting).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const third = await web.next();
    third.succeed();

    const status = await until(system, s => s.web.apply.state === 'applied');
    expect(status.web.runtime.spec).toEqual(app(1));
    system.stop();
  });

  it('a newer spec cuts a backoff short instead of waiting it out', async () => {
    vi.useFakeTimers();
    const web = new FakeRuntime();
    const system = await booted(web);
    await system.set('web', app(1));
    const broken = await web.next();
    broken.fail('bad config');
    await until(system, s => s.web.apply.state === 'failed');

    await system.set('web', app(2));
    const fixed = await web.next();

    expect(fixed.spec).toEqual(app(2));
    fixed.succeed();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(web.history).toEqual([undefined, 1, 2]);
    system.stop();
  });
});
