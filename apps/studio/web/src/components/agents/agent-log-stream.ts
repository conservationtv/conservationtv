import { LogSchema, type Log } from '@conservationtv/agent-sdk';

import { streamFromAgent } from '@/lib/agent-connection';
import { quietWatch, retryDelay, StreamQuiet, wait } from '@/lib/follow-stream';
import { serverSentEvents } from '@/lib/server-sent-events';
import type { AgentLogLine, AgentLogsStore } from '@/stores/agent-logs';

// Following an agent's logs (`GET /logs/events`), read over iroh and told to the page's store (src/stores/agent-logs.ts)
// as they arrive. A stream ends after a while by design: the next is asked for at once, carrying on after the last line
// heard. One that fails, or goes quiet for longer than the agent's pings allow, is asked for again after a wait that
// grows with each failure in a row.

/** The lines a `lines` event's data carries, or undefined for data this app can't read. */
function linesOf(data: string): Log | undefined {
  try {
    return LogSchema.parse(JSON.parse(data));
  } catch {
    return undefined;
  }
}

/** The path to ask for the stream at: after the last line heard, if any was. */
function pathAfter(run: string | null, last: AgentLogLine | undefined): string {
  if (run === null || last === undefined) return '/logs/events';
  const query = new URLSearchParams({ run, after: String(last.sequence) });
  return `/logs/events?${query.toString()}`;
}

/** One stream, until it ends; throws if it can't be asked for, breaks, or goes quiet. */
async function followOnce(
  organisationId: string,
  agentPublicId: string,
  store: AgentLogsStore,
  signal: AbortSignal
): Promise<void> {
  const quiet = quietWatch();
  const listening = AbortSignal.any([signal, quiet.signal]);
  try {
    // Ask after the last line heard, then tell the store each batch as it comes. Any event, a ping included, shows
    // the stream is alive; one the app can't read is only that. The stream ends when the agent ends it, the caller
    // stops following, or it goes quiet, which is the one that counts as a failure.
    const { run, lines } = store.getSnapshot().context;
    const response = await streamFromAgent(organisationId, agentPublicId, pathAfter(run, lines.at(-1)), listening);
    if (!response.body) return;
    for await (const event of serverSentEvents(response.body, listening)) {
      quiet.restart();
      const heard = event.event === 'lines' ? linesOf(event.data) : undefined;
      if (heard) store.trigger.heard(heard);
    }
  } finally {
    quiet.stop();
  }
  if (quiet.signal.aborted && !signal.aborted) throw new StreamQuiet();
}

/**
 * Follow the agent's logs into `store` until `signal` aborts: a stream after another, each carrying on from the last,
 * and saying so in the store when one is lost.
 */
export async function followAgentLogs(
  organisationId: string,
  agentPublicId: string,
  store: AgentLogsStore,
  signal: AbortSignal
): Promise<void> {
  let failures = 0;
  while (!signal.aborted) {
    try {
      await followOnce(organisationId, agentPublicId, store, signal);
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      store.trigger.lost({ failure: error instanceof Error ? error.message : String(error) });
      failures += 1;
      await wait(retryDelay(failures), signal);
    }
  }
}
