// What following an agent's server-sent events over iroh shares, whatever the stream: noticing one that has gone quiet,
// and waiting longer after each failure in a row before asking again. A stream ends after a while by design, and the
// agent pings while it has nothing to say, so silence for longer than its pings allow means the connection is gone.

/** How long a stream may go without an event, pings included, before it is taken as gone. */
const QUIET_MS = 45_000;
/** How long to wait before asking again after a failure; doubled for each failure in a row. */
const RETRY_MS = 3_000;
/** The longest wait between attempts. */
const RETRY_MAX_MS = 30_000;

/** The stream went quiet: the agent stopped pinging, so the connection beneath is probably gone. */
export class StreamQuiet extends Error {
  constructor() {
    super('The connector stopped answering.');
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(handle);
      resolve();
    };
    const handle = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** How long to wait before asking again, after `failures` failures in a row. */
export function retryDelay(failures: number): number {
  return Math.min(RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS);
}

/** A signal that aborts once `restart` hasn't been called for `QUIET_MS`, and a way to stop watching. */
export function quietWatch() {
  const quiet = new AbortController();
  let timer = setTimeout(() => quiet.abort(), QUIET_MS);
  return {
    signal: quiet.signal,
    restart: () => {
      clearTimeout(timer);
      timer = setTimeout(() => quiet.abort(), QUIET_MS);
    },
    stop: () => clearTimeout(timer)
  };
}
