import { LogSchema, type Log } from '@conservationtv/agent-sdk';

import { streamFromAgent } from '@/lib/agent-connection';
import { serverSentEvents } from '@/lib/server-sent-events';
import type { AgentLogLine, AgentLogsStore } from '@/stores/agent-logs';

const QUIET_MS = 45_000;
const RETRY_MS = 3_000;
const RETRY_MAX_MS = 30_000;

class StreamQuiet extends Error {
  constructor() {
    super('The agent stopped answering.');
  }
}

function linesOf(data: string): Log | undefined {
  try {
    return LogSchema.parse(JSON.parse(data));
  } catch {
    return undefined;
  }
}

function pathAfter(run: string | null, last: AgentLogLine | undefined): string {
  if (run === null || last === undefined) return '/logs/events';
  const query = new URLSearchParams({ run, after: String(last.sequence) });
  return `/logs/events?${query.toString()}`;
}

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

function quietWatch() {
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

async function followOnce(
  organisationId: string,
  agentPublicId: string,
  store: AgentLogsStore,
  signal: AbortSignal
): Promise<void> {
  const quiet = quietWatch();
  const listening = AbortSignal.any([signal, quiet.signal]);
  try {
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
      await wait(Math.min(RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS), signal);
    }
  }
}
