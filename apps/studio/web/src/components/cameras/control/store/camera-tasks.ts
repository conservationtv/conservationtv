export type CameraClock = (milliseconds: number, fire: () => void) => () => void;

export const realClock: CameraClock = (milliseconds, fire) => {
  const handle = setTimeout(fire, milliseconds);
  return () => clearTimeout(handle);
};

/** What a store has running, each under a name, and how to call each off. */
export interface NamedTasks {
  /** Start something under a name, calling off whatever was running under it before. */
  start: (name: string, begin: () => () => void) => void;
  /** Call off what is running under a name, if anything is. */
  stop: (name: string) => void;
  stopAll: () => void;
}

export function namedTasks(): NamedTasks {
  const running = new Map<string, () => void>();
  const stop = (name: string) => {
    const cancel = running.get(name);
    running.delete(name);
    cancel?.();
  };
  return {
    start: (name, begin) => {
      stop(name);
      running.set(name, begin());
    },
    stop,
    stopAll: () => {
      const cancels = [...running.values()];
      running.clear();
      for (const cancel of cancels) cancel();
    }
  };
}
