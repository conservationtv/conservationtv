// One thing the stack runs: a task that ends (a database migrated), a server that stays, or a Rust server, rebuilt as
// its sources change and only replaced once the new build is good.

import { setTimeout as sleep } from 'node:timers/promises';
import { build, copyToRun, readMetadata, localCrates, watchSources } from './cargo.ts';
import { portTaken, run, stop, type Command, type Running } from './processes.ts';

export type Status = 'off' | 'waiting' | 'building' | 'starting' | 'ready' | 'done' | 'failed';

export interface Definition {
  name: string;
  title: string;
  /** What it is, in a few words. */
  about: string;
  /** A task is over when it ends well; a server is expected to stay. */
  kind: 'task' | 'server';
  /** What it runs. For a Rust service, its arguments: the executable is what `crate` builds. */
  command: readonly string[];
  /** The binary crate a Rust service is, named as its executable. */
  crate?: string;
  /** Where it runs, from the repository's root. */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Variables it needs a value for, where the environment has none. */
  defaults?: NodeJS.ProcessEnv;
  /** Services that must be ready first. */
  after?: readonly string[];
  /** The URL that answers once a server is ready. */
  ready?: string;
  /** The text in its output that says it is ready: a server has this or `ready`. */
  readyLine?: string;
  /** The page to open for it. */
  link?: string;
  /** Not started with the stack: from the page, or named with `--with`. */
  optional?: boolean;
  /** Why it can't be started, when something it needs is missing. */
  missing?: () => string | null;
}

/** A service as the page shows it. */
export interface View {
  name: string;
  title: string;
  about: string;
  kind: Definition['kind'];
  status: Status;
  detail: string | null;
  link: string | null;
}

export interface Hooks {
  root: string;
  env: NodeJS.ProcessEnv;
  /** Resolves once the service named is ready, or rejects when `signal` aborts. */
  whenReady: (name: string, signal: AbortSignal) => Promise<void>;
  changed: (service: Service) => void;
  logged: (service: Service, line: string) => void;
}

const ended = (code: number | null) => `It ended with ${code === null ? 'a signal' : `code ${code}`}`;

const LOG_LINES = 2000;
/** The longest a server may take to answer before it is said to be slow. It is still waited for. */
const SLOW_MS = 60_000;
/** How long a server may answer with errors before that is said: a Worker does while it starts. */
const ERRORS_MS = 5000;

/** The status `url` answers with, or null when it doesn't answer. */
async function statusOf(url: string): Promise<number | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null);
  await response?.body?.cancel();
  return response?.status ?? null;
}

export class Service {
  readonly definition: Definition;
  readonly log: string[] = [];
  status: Status = 'off';
  detail: string | null = null;
  private readonly hooks: Hooks;
  /** Aborted when this run of it is stopped. */
  private current: AbortController | null = null;
  private process: Running | null = null;
  private building: Running | null = null;
  /** Its sources changed while they were being built. */
  private stale = false;
  /** Stops and starts, one at a time and in order. */
  private queue: Promise<void> = Promise.resolve();

  constructor(definition: Definition, hooks: Hooks) {
    this.definition = definition;
    this.hooks = hooks;
  }

  get view(): View {
    const { name, title, about, kind, link } = this.definition;
    return { name, title, about, kind, status: this.status, detail: this.detail, link: link ?? null };
  }

  get isReady(): boolean {
    return this.status === 'ready' || this.status === 'done';
  }

  get isOn(): boolean {
    return this.current !== null;
  }

  /** Starts it, unless it is on. A failure is its status, not thrown. */
  start(): void {
    if (this.current !== null) return;
    const run = new AbortController();
    this.current = run;
    this.set('waiting', null);
    this.queue = this.queue.then(() => this.launch(run.signal)).catch(error => this.fail(run.signal, error));
  }

  /** Stops it, resolving once it and everything it started have gone. */
  async stop(): Promise<void> {
    this.current?.abort();
    this.current = null;
    const gone = this.queue.then(() => this.end());
    this.queue = gone;
    await gone;
    if (this.current === null) this.set('off', null);
  }

  private async end(): Promise<void> {
    const ending = this.process;
    this.process = null;
    if (ending !== null) await stop(ending, this.definition.crate !== undefined);
  }

  private set(status: Status, detail: string | null) {
    this.status = status;
    this.detail = detail;
    this.hooks.changed(this);
  }

  readonly write = (line: string) => {
    this.log.push(line);
    if (this.log.length > LOG_LINES) this.log.shift();
    this.hooks.logged(this, line);
  };

  private fail(signal: AbortSignal, error: Error) {
    if (signal.aborted) return;
    this.write(error.message);
    // Off, so that starting it again is a new run.
    this.current?.abort();
    this.current = null;
    this.set('failed', error.message);
  }

  // What is missing first; then what it needs, with a Rust service building meanwhile; then it runs.
  private async launch(signal: AbortSignal): Promise<void> {
    const { after = [], missing, crate } = this.definition;
    const reason = missing?.() ?? null;
    if (reason !== null) throw new Error(reason);
    // A run that ended by itself left nothing to stop, but may have left children.
    await this.end();
    const ready = after.map(name => this.hooks.whenReady(name, signal));
    if (crate === undefined) {
      await Promise.all(ready);
      await this.spawn(this.command(), signal);
      return;
    }
    // Built while what it needs starts.
    this.set('building', null);
    const metadata = await readMetadata(this.hooks.root, this.hooks.env, this.write);
    signal.throwIfAborted();
    watchSources(localCrates(metadata, crate), signal, () => void this.rebuild(crate, signal));
    const needed = Promise.all(ready);
    // Handled below: stopping while it builds rejects this first.
    needed.catch(() => {});
    const built = await this.build(crate, signal);
    signal.throwIfAborted();
    if (built === null) {
      // Still on: the next change to its sources builds it again.
      this.set('failed', 'The build failed: it is tried again when a file changes');
      return;
    }
    this.set('waiting', null);
    await needed;
    await this.spawn(this.command(copyToRun(built.executable)), signal);
  }

  private async build(crate: string, signal: AbortSignal) {
    const started = Date.now();
    const { running, built } = build(this.hooks.root, this.hooks.env, crate, this.write);
    this.building = running;
    const abort = () => void stop(running, false);
    signal.addEventListener('abort', abort);
    const made = await built;
    signal.removeEventListener('abort', abort);
    this.building = null;
    if (!signal.aborted) {
      this.write(`${made === null ? 'The build failed' : 'Built'} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    }
    return made;
  }

  /**
   * Builds it again, then puts the new build in the running one's place: only when it is good, and differs. A change
   * during a build has it built once more when that one ends.
   */
  private async rebuild(crate: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    if (this.building !== null) {
      this.stale = true;
      return;
    }
    this.set(this.process === null ? 'building' : this.status, 'Rebuilding…');
    const built = await this.build(crate, signal);
    if (signal.aborted) return;
    if (this.stale) {
      this.stale = false;
      await this.rebuild(crate, signal);
    } else if (built !== null && !(built.fresh && this.process !== null)) this.replace(built.executable, signal);
    else this.keep(built !== null);
  }

  /** Goes on with what runs, if anything does: the build changed nothing, or failed. */
  private keep(good: boolean) {
    if (good) this.set(this.status, null);
    else if (this.process === null) this.set('failed', 'The build failed: it is tried again when a file changes');
    else this.set(this.status, 'The build failed: the last good one still runs');
  }

  /** Puts a new build in the running one's place. */
  private replace(executable: string, signal: AbortSignal) {
    this.queue = this.queue
      .then(async () => {
        signal.throwIfAborted();
        this.set('starting', 'Restarting with the new build');
        await this.end();
        await this.spawn(this.command(copyToRun(executable)), signal);
      })
      .catch(error => this.fail(signal, error));
  }

  private command(executable?: string): Command {
    const { command, cwd, env, defaults } = this.definition;
    const [first, ...rest] = executable === undefined ? command : [executable, ...command];
    return {
      command: first,
      args: rest,
      cwd: `${this.hooks.root}/${cwd}`,
      env: { ...defaults, ...this.hooks.env, ...env }
    };
  }

  private async spawn(command: Command, signal: AbortSignal): Promise<void> {
    await this.checkPort();
    signal.throwIfAborted();
    this.set('starting', null);
    const saidReady = Promise.withResolvers<void>();
    const { readyLine, kind } = this.definition;
    const running = run(command, line => {
      this.write(line);
      if (readyLine !== undefined && line.includes(readyLine)) saidReady.resolve();
    });
    this.process = running;
    if (kind === 'task') await this.finish(running, signal);
    // Not waited for, so it can be stopped while it starts.
    else this.serve(running, saidReady.promise, signal);
  }

  private async checkPort(): Promise<void> {
    if (this.definition.ready === undefined) return;
    const { port } = new URL(this.definition.ready);
    if (await portTaken(Number(port))) {
      throw new Error(`Port ${port} is already in use: is it running outside the stack?`);
    }
  }

  /** Waits for a task to end well, stopping it if this run of it is. */
  private async finish(running: Running, signal: AbortSignal): Promise<void> {
    const abort = () => void stop(running, false);
    signal.addEventListener('abort', abort);
    const code = await running.exited;
    signal.removeEventListener('abort', abort);
    if (code !== 0) throw new Error(ended(code));
    if (!signal.aborted) this.set('done', null);
  }

  /** Follows a server until it is ready, and if it ends by itself. */
  private serve(running: Running, saidReady: Promise<void>, signal: AbortSignal) {
    const stillThis = () => !signal.aborted && this.process === running;
    void running.exited.then(code => {
      if (stillThis()) this.exited(code, signal);
    });
    const { ready } = this.definition;
    void (ready === undefined ? saidReady : this.answers(ready, stillThis)).then(() => {
      if (stillThis()) this.set('ready', null);
    });
  }

  /** A server ended by itself. A Rust one stays on, for the next change to its sources to start it again. */
  private exited(code: number | null, signal: AbortSignal) {
    this.process = null;
    const message = ended(code);
    if (this.definition.crate === undefined) this.fail(signal, new Error(message));
    else this.set('failed', message);
  }

  /** Resolves once `url` answers with anything but a server error, which a Worker does while it starts. */
  private async answers(url: string, stillThis: () => boolean): Promise<void> {
    const started = Date.now();
    while (stillThis()) {
      const status = await statusOf(url);
      if (status !== null && status < 500) return;
      if (stillThis()) this.saySlow(status, Date.now() - started);
      await sleep(200);
    }
  }

  /** Says, once, why a server isn't ready yet: it answers with an error, or not at all. */
  private saySlow(status: number | null, waited: number) {
    if (waited < (status === null ? SLOW_MS : ERRORS_MS)) return;
    const detail = status === null ? 'Slow to answer' : `Answers with an error (${status}): see its log`;
    if (this.detail !== detail) this.set('starting', detail);
  }
}
