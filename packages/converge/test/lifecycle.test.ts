import { BehaviorSubject, Subject, firstValueFrom } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotMutating, controller, type MutatorRun, type SystemSpec } from '../src/index.ts';
import { AppSpecSchema, FakeRuntime, app, flush, revisionFor, succeedAfter, until, started } from './harness.ts';

type WebOnly = Record<'web', FakeRuntime['controller']>;

type Pair = Record<'web' | 'db', FakeRuntime['controller']>;

afterEach(() => {
  vi.useRealTimers();
});

describe('starting', () => {
  it('finalizes a key that is absent at boot, so something removed while the system was down is still torn down', async () => {
    const web = new FakeRuntime();
    const system = await started({ controllers: { web: web.controller } });

    const call = await web.next();
    expect(call.kind).toBe('finalize');
    call.succeed();

    const status = await until(system, s => s.web.apply.state === 'applied');
    expect(status.web.apply.revision).toBeNull();
    system.stop();
  });

  it('resumes the restored spec before any mutation arrives', async () => {
    const web = new FakeRuntime();
    const system = await started({ controllers: { web: web.controller }, restore: async () => ({ web: app(3) }) });

    const call = await web.next();
    expect(call.kind).toBe('execute');
    expect(call.spec).toEqual(app(3));
    system.stop();
  });

  it("boots the agent's way: a spec fixed in code is the first thing the runtime runs", async () => {
    const web = new FakeRuntime();
    const system = await started({ controllers: { web: web.controller }, restore: async () => ({ web: app(1) }) });

    const execute = await web.next();
    expect(execute.kind).toBe('execute');
    expect(execute.spec).toEqual(app(1));
    execute.succeed();
    await until(system, s => s.web.apply.state === 'applied' && s.web.apply.revision === revisionFor(app(1)));
    expect(web.history).toEqual([1]);
    system.stop();
  });

  it('reports nothing at all until every runtime has reported a status of its own', async () => {
    const silent = new Subject<string>();
    const quiet = controller({ spec: AppSpecSchema, status: silent, execute: async () => undefined });
    const web = new FakeRuntime(true, succeedAfter(0));
    const system = await started({ controllers: { web: web.controller, quiet } });

    const first = firstValueFrom(system.status$);
    let reported = false;
    void first.then(() => {
      reported = true;
    });
    await flush();
    expect(reported).toBe(false);

    silent.next('up');
    const status = await first;
    expect(status.quiet.runtime).toBe('up');
    system.stop();
  });
});

describe('mutators', () => {
  it('takes changes from its run and from outside it through one queue, in the order they are made', async () => {
    const web = new FakeRuntime(true, succeedAfter(0));
    const db = new FakeRuntime(true, succeedAfter(0));
    const source: MutatorRun<Pair> = context => {
      void context.update(draft => {
        draft.web = app(1);
      });
    };
    const system = await started({ controllers: { web: web.controller, db: db.controller }, mutator: source });

    await system.set('db', app(1));
    await system.set('web', app(2));
    await until(
      system,
      s =>
        s.web.apply.state === 'applied' &&
        s.web.apply.revision === revisionFor(app(2)) &&
        s.db.apply.state === 'applied' &&
        s.db.apply.revision === revisionFor(app(1))
    );

    expect(web.running.getValue().spec).toEqual(app(2));
    expect(db.running.getValue().spec).toEqual(app(1));
    system.stop();
  });
});

describe('persisting', () => {
  it('persists a spec before applying it, so the runtime is never ahead of storage', async () => {
    const events: string[] = [];
    const web = new FakeRuntime(true, call => {
      events.push(`${call.kind} ${call.spec?.version}`);
      call.succeed();
    });
    const sink = async (spec: SystemSpec<WebOnly>) => {
      events.push(`sink ${spec.web?.version}`);
    };
    const system = await started({ controllers: { web: web.controller }, sink });

    await system.set('web', app(1));
    await until(system, s => s.web.apply.revision === revisionFor(app(1)) && s.web.apply.state === 'applied');

    expect(events).toEqual(['finalize undefined', 'sink 1', 'execute 1']);
    system.stop();
  });

  it('rejects a mutation whose sink fails, leaving the desired state as it was, and carries on', async () => {
    const web = new FakeRuntime(true, succeedAfter(0));
    const sink = async (spec: SystemSpec<WebOnly>) => {
      if (spec.web?.version === 2) throw new Error('disk full');
    };
    const system = await started({ controllers: { web: web.controller }, sink });

    await system.set('web', app(1));
    await expect(system.set('web', app(2))).rejects.toThrow('disk full');
    await system.set('web', app(3));
    await until(system, s => s.web.apply.revision === revisionFor(app(3)) && s.web.apply.state === 'applied');

    expect(web.history).not.toContain(2);
    expect(web.running.getValue().spec).toEqual(app(3));
    system.stop();
  });

  it('a restart resumes from storage and reports the same revision, without any mutation', async () => {
    let stored: SystemSpec<WebOnly> = {};
    const sink = async (spec: typeof stored) => {
      stored = spec;
    };
    const restore = async () => stored;

    const before = new FakeRuntime(true, succeedAfter(0));
    const first = await started({ controllers: { web: before.controller }, sink, restore });
    await first.set('web', app(5));
    const converged = await until(
      first,
      s => s.web.apply.revision === revisionFor(app(5)) && s.web.apply.state === 'applied'
    );
    first.stop();

    const after = new FakeRuntime(true, succeedAfter(0));
    const second = await started({ controllers: { web: after.controller }, sink, restore });
    const resumed = await until(second, s => s.web.apply.state === 'applied');

    expect(resumed.web.apply.revision).toBe(converged.web.apply.revision);
    expect(after.running.getValue().spec).toEqual(app(5));
    second.stop();
  });

  it('reports as its spec the last one the sink saved', async () => {
    const saved: SystemSpec<WebOnly>[] = [];
    const sink = async (spec: SystemSpec<WebOnly>) => {
      if (spec.web?.version === 2) throw new Error('disk full');
      saved.push(spec);
    };
    const web = new FakeRuntime(true, succeedAfter(0));
    const system = await started({ controllers: { web: web.controller }, sink });

    await system.set('web', app(1));
    await expect(system.set('web', app(2))).rejects.toThrow('disk full');

    expect(system.spec()).toEqual(saved.at(-1));
    expect(system.spec()).toEqual({ web: app(1) });
    system.stop();
  });
});

describe('stopping', () => {
  it('aborts the apply in flight, and nothing is retried afterwards', async () => {
    vi.useFakeTimers();
    const web = new FakeRuntime();
    const system = await started({ controllers: { web: web.controller } });
    const boot = await web.next();
    boot.succeed();

    await system.set('web', app(1));
    const call = await web.next();
    system.stop();

    expect(call.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(web.calls).toHaveLength(2);
  });

  it('leaves the runtime running as it was: stopping is not removing', async () => {
    const web = new FakeRuntime(true, succeedAfter(0));
    const system = await started({ controllers: { web: web.controller } });
    await system.set('web', app(1));
    await until(system, s => s.web.apply.revision === revisionFor(app(1)) && s.web.apply.state === 'applied');

    system.stop();
    await flush();

    expect(web.running.getValue().spec).toEqual(app(1));
    expect(web.calls.at(-1)?.kind).toBe('execute');
  });

  it('turns changes away once stopping, and finishes the save already under way before it stops', async () => {
    const stored: (number | undefined)[] = [];
    const saving: (() => void)[] = [];
    const sink = async (spec: SystemSpec<WebOnly>) => {
      await new Promise<void>(resolve => saving.push(resolve));
      stored.push(spec.web?.version);
    };
    const web = new FakeRuntime(true, succeedAfter(0));
    const system = await started({ controllers: { web: web.controller }, sink });
    const first = system.set('web', app(1));
    await flush();

    let stopped = false;
    const stopping = system.stop().then(() => {
      stopped = true;
    });
    await expect(system.set('web', app(7))).rejects.toThrow(NotMutating);
    await flush();
    expect(stopped).toBe(false);

    saving[0]?.();
    await first;
    await stopping;
    expect(stored).toEqual([1]);
    expect(web.history).not.toContain(1);
  });

  it('disposes each runtime once, only after its calls have settled, and never finalizes', async () => {
    const web = new FakeRuntime(false);
    const dispose = vi.fn();
    const system = await started({ controllers: { web: { ...web.controller, dispose } } });
    const boot = await web.next();
    boot.succeed();
    await system.set('web', app(1));
    const applying = await web.next();

    const stopping = system.stop();
    await flush();
    expect(applying.signal.aborted).toBe(true);
    expect(dispose).not.toHaveBeenCalled();

    applying.succeed();
    await stopping;
    expect(dispose).toHaveBeenCalledOnce();
    expect(web.history).toEqual([undefined, 1]);
  });

  it('stops its mutator, and turns its changes away', async () => {
    const signals: AbortSignal[] = [];
    const source: MutatorRun<WebOnly> = context => {
      signals.push(context.signal);
    };
    const web = new FakeRuntime(true, succeedAfter(0));
    const system = await started({ controllers: { web: web.controller }, mutator: source });
    expect(signals.map(signal => signal.aborted)).toEqual([false]);

    await system.stop();

    expect(signals.map(signal => signal.aborted)).toEqual([true]);
    await expect(system.set('web', app(1))).rejects.toThrow(NotMutating);
    expect(() => system.context.spec()).toThrow(NotMutating);
  });
});

describe('status', () => {
  it("pairs each runtime's own live status with how far the system has got applying its spec", async () => {
    const beats = new BehaviorSubject(0);
    const heartbeat = controller({ spec: AppSpecSchema, status: beats, execute: async () => undefined });
    const system = await started({ controllers: { heartbeat } });
    await system.set('heartbeat', app(1));
    await until(system, s => s.heartbeat.apply.state === 'applied' && s.heartbeat.apply.revision !== null);

    // The runtime reports on its own schedule; nothing about the spec changed.
    beats.next(1);
    beats.next(2);

    const status = await until(system, s => s.heartbeat.runtime === 2);
    expect(status.heartbeat.apply).toEqual({ state: 'applied', revision: revisionFor(app(1)) });
    system.stop();
  });
});
