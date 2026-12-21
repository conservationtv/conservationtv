import { ActivitySnapshotSchema, HttpError, type ActivitySnapshot } from '@conservationtv/agent-sdk';

import { streamFromAgent } from '@/lib/agent-connection';
import { quietWatch, retryDelay, StreamQuiet, wait } from '@/lib/follow-stream';
import { serverSentEvents } from '@/lib/server-sent-events';
import type { AgentActivityStore } from '@/stores/agent-activity';

// Following what an agent is doing (`GET /activity/events`), read over iroh and told to the page's store
// (src/stores/agent-activity.ts) as it changes. Each `activity` event is the whole picture, so a stream that ends, by
// design or not, is simply asked for again: after a failure, after a wait that grows with each failure in a row. An
// agent too old to serve it answers 404 or 412, which is said once and not asked again.

/** What an `activity` event's data carries, or undefined for data this app can't read. */
function snapshotOf(data: string): ActivitySnapshot | undefined {
  try {
    return ActivitySnapshotSchema.parse(JSON.parse(data));
  } catch {
    return undefined;
  }
}

/**
 * After a stream failed: false if the agent refused it because it doesn't serve it (404 for a path it doesn't know,
 * 412 for a version it doesn't), said once in the store; otherwise the loss is said there, and true to ask again.
 */
function recover(error: Error, store: AgentActivityStore): boolean {
  if (error instanceof HttpError && (error.status === 404 || error.status === 412)) {
    store.trigger.unsupported();
    return false;
  }
  store.trigger.lost({ failure: error.message });
  return true;
}

/** One stream, until it ends; throws if it can't be asked for, breaks, or goes quiet. */
async function followOnce(
  organisationId: string,
  agentPublicId: string,
  store: AgentActivityStore,
  signal: AbortSignal
): Promise<void> {
  const quiet = quietWatch();
  const listening = AbortSignal.any([signal, quiet.signal]);
  try {
    // Any event, a ping included, shows the stream is alive; only `activity` says anything.
    const response = await streamFromAgent(organisationId, agentPublicId, '/activity/events', listening);
    if (!response.body) return;
    for await (const event of serverSentEvents(response.body, listening)) {
      quiet.restart();
      const heard = event.event === 'activity' ? snapshotOf(event.data) : undefined;
      if (heard) store.trigger.heard(heard);
    }
  } finally {
    quiet.stop();
  }
  if (quiet.signal.aborted && !signal.aborted) throw new StreamQuiet();
}

/**
 * Follow what the agent is doing into `store` until `signal` aborts, saying so in the store when the stream is lost or
 * the agent doesn't serve it. A stream that ends is asked for again at once; after a failure, after a wait that grows
 * each time, unless the agent said it doesn't serve it (404 for a path it doesn't know, 412 for a version it doesn't),
 * which ends following for good.
 */
export async function followAgentActivity(
  organisationId: string,
  agentPublicId: string,
  store: AgentActivityStore,
  signal: AbortSignal
): Promise<void> {
  let failures = 0;
  while (!signal.aborted) {
    // Each pass is one stream: a clean end asks again at once, a failure waits first, and refusal ends following.
    try {
      await followOnce(organisationId, agentPublicId, store, signal);
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      if (!recover(error instanceof Error ? error : new Error(String(error)), store)) return;
      failures += 1;
      await wait(retryDelay(failures), signal);
    }
  }
}
