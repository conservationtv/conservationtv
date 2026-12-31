// The services together: started in the order they need each other, and stopped in the reverse.

import { Service, type Definition, type View } from './service.ts';

/** Something that happened, for whoever follows the stack. */
export type Happened = ServiceChanged | LineLogged;

export interface ServiceChanged {
  type: 'service';
  service: View;
}

export interface LineLogged {
  type: 'log';
  name: string;
  line: string;
}

export class Stack {
  private readonly services: Map<string, Service>;
  private readonly followers = new Set<(happened: Happened) => void>();
  /** Told whenever a service's status changes, to look again at what it waits for. */
  private readonly waiting = new Set<() => void>();

  // Its services are made first, then what each needs is looked up among them.
  constructor(root: string, env: NodeJS.ProcessEnv, definitions: readonly Definition[]) {
    const hooks = {
      root,
      env,
      whenReady: (name: string, signal: AbortSignal) => this.whenReady(name, signal),
      changed: (service: Service) => {
        this.tell({ type: 'service', service: service.view });
        for (const look of this.waiting) look();
      },
      logged: (service: Service, line: string) => this.tell({ type: 'log', name: service.definition.name, line })
    };
    this.services = new Map(definitions.map(definition => [definition.name, new Service(definition, hooks)]));
    for (const { name, after = [] } of definitions) {
      for (const needed of after)
        if (!this.services.has(needed)) throw new Error(`${name} needs ${needed}, which isn't there`);
    }
  }

  get views(): View[] {
    return [...this.services.values()].map(service => service.view);
  }

  has(name: string): boolean {
    return this.services.has(name);
  }

  logOf(name: string): readonly string[] {
    return this.find(name).log;
  }

  /** Calls `follower` with everything that happens, until the function returned is called. */
  follow(follower: (happened: Happened) => void): () => void {
    this.followers.add(follower);
    return () => this.followers.delete(follower);
  }

  /** Starts every service that isn't optional, and those named. */
  startAll(named: readonly string[]) {
    for (const { definition } of this.services.values()) {
      if (definition.optional !== true || named.includes(definition.name)) this.start(definition.name);
    }
  }

  /** Starts a service, and what it needs that isn't on or done. */
  start(name: string) {
    const service = this.find(name);
    for (const needed of service.definition.after ?? []) if (!this.find(needed).isReady) this.start(needed);
    // One that is done runs again.
    if (service.status === 'done') void service.stop().then(() => service.start());
    else service.start();
  }

  stop(name: string): Promise<void> {
    return this.find(name).stop();
  }

  async restart(name: string): Promise<void> {
    await this.stop(name);
    this.start(name);
  }

  /** Stops everything, each service after those that need it. */
  async stopAll(): Promise<void> {
    const stopping = new Map<string, Promise<void>>();
    const stopOne = (name: string): Promise<void> => {
      const already = stopping.get(name);
      if (already !== undefined) return already;
      const needing = [...this.services.values()].filter(({ definition }) => definition.after?.includes(name));
      const stopped = Promise.all(needing.map(({ definition }) => stopOne(definition.name))).then(() =>
        this.stop(name)
      );
      stopping.set(name, stopped);
      return stopped;
    };
    await Promise.all([...this.services.keys()].map(stopOne));
  }

  private find(name: string): Service {
    const service = this.services.get(name);
    if (service === undefined) throw new Error(`There is no service ${name}`);
    return service;
  }

  private tell(happened: Happened) {
    for (const follower of this.followers) follower(happened);
  }

  private whenReady(name: string, signal: AbortSignal): Promise<void> {
    const service = this.find(name);
    return new Promise((resolve, reject) => {
      const look = () => {
        if (!service.isReady && !signal.aborted) return;
        this.waiting.delete(look);
        signal.removeEventListener('abort', look);
        if (signal.aborted) reject(new Error('Stopped'));
        else resolve();
      };
      this.waiting.add(look);
      signal.addEventListener('abort', look);
      look();
    });
  }
}
