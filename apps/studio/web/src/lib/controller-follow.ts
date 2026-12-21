import { api } from '@/lib/api';

// Following an organisation's controller (`organisations.controller.follow`): a WebSocket that says only that something
// changed (a decision, the configuration, an agent starting or stopping answering, a subject's health), on which
// whatever reads the organisation asks again. While it is open it sends `watch` every `WATCH_MS`: the controller sets
// no timer of its own, and notices an agent that has gone when someone connected to it says to look. One that closes or fails is dialled again after a wait that grows with each failure in a row;
// whatever changed meanwhile is caught by asking again once it opens.

/** How long to wait before dialling again after a failure; doubled for each failure in a row. */
const RETRY_MS = 1_000;
/** The longest wait between attempts. */
const RETRY_MAX_MS = 30_000;
/** How often the controller is asked to look, while the socket is open. */
const WATCH_MS = 15_000;

/** Resolves after `ms`, or as soon as `signal` aborts. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(handle);
      resolve();
    };
    const handle = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** One socket, until it closes: resolves with whether it ever opened. */
function followOnce(organisationId: string, onChanged: () => void, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const socket = new WebSocket(api.organisations.controller.follow({ id: organisationId }));
    let opened = false;
    let watching: ReturnType<typeof setInterval> | undefined = undefined;
    const stop = () => socket.close();
    signal.addEventListener('abort', stop, { once: true });
    socket.addEventListener('open', () => {
      opened = true;
      watching = setInterval(() => socket.send('watch'), WATCH_MS);
      // It may have been away while things changed.
      onChanged();
    });
    socket.addEventListener('message', onChanged);
    socket.addEventListener('close', () => {
      clearInterval(watching);
      signal.removeEventListener('abort', stop);
      resolve(opened);
    });
  });
}

/** Follow the organisation's controller until `signal` aborts, calling `onChanged` whenever something changed. */
export async function followController(organisationId: string, onChanged: () => void, signal: AbortSignal) {
  let failures = 0;
  while (!signal.aborted) {
    const opened = await followOnce(organisationId, onChanged, signal);
    failures = opened ? 0 : failures + 1;
    if (signal.aborted) return;
    await wait(Math.min(RETRY_MS * 2 ** failures, RETRY_MAX_MS), signal);
  }
}
