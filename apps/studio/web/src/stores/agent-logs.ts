import { createContext, useContext } from 'react';
import type { Log } from '@conservationtv/agent-sdk';
import type { StoreFromStoreConfig } from '@xstate/store';

// What a page has heard of an agent's logs while it follows them (src/components/agents/agent-log-stream.ts), and
// which of them it shows. Not a query: the lines arrive one at a time on a stream, and nothing is cached between
// visits.

/** One line the agent logged, as its API gives it. */
export type AgentLogLine = Log['lines'][number];

/** Where following is: asking for the stream, hearing it, or cut off and about to ask again. */
export type AgentLogsLink = 'connecting' | 'following' | 'lost';

/** Which lines are shown: all of them, or only what went wrong or may have. */
export type AgentLogsShowing = 'all' | 'problems';

interface AgentLogsContext {
  /** The run the lines are of: the agent's sequence numbers start again with each. */
  run: string | null;
  /** The lines heard, oldest first, up to `KEPT_LINES`. */
  lines: AgentLogLine[];
  link: AgentLogsLink;
  /** Why the stream was lost, while it is. */
  failure: string | null;
  showing: AgentLogsShowing;
}

/** What the agent said in one event: some lines, and the run they are of. */
type HeardEvent = Log;

interface LostEvent {
  failure: string;
}

interface ShowEvent {
  showing: AgentLogsShowing;
}

/** As many lines as the agent keeps: catching up gives no more than that. */
const KEPT_LINES = 1_000;

const initialContext: AgentLogsContext = { run: null, lines: [], link: 'connecting', failure: null, showing: 'all' };

export const agentLogsStoreConfig = {
  context: initialContext,
  on: {
    /**
     * Lines heard, carrying on from the last. Of another run than theirs, the agent started again, so they start over.
     */
    heard: (context: AgentLogsContext, event: HeardEvent): AgentLogsContext => {
      const before = event.run === context.run ? context.lines : [];
      return {
        ...context,
        run: event.run,
        lines: [...before, ...event.lines].slice(-KEPT_LINES),
        link: 'following',
        failure: null
      };
    },
    lost: (context: AgentLogsContext, event: LostEvent): AgentLogsContext => ({
      ...context,
      link: 'lost',
      failure: event.failure
    }),
    show: (context: AgentLogsContext, event: ShowEvent): AgentLogsContext => ({ ...context, showing: event.showing })
  }
};

export type AgentLogsStore = StoreFromStoreConfig<typeof agentLogsStoreConfig>;

/** One store per agent's logs, created by AgentLogs and shared with its parts. */
export const AgentLogsStoreContext = createContext<AgentLogsStore | null>(null);

export function useAgentLogsStore(): AgentLogsStore {
  const store = useContext(AgentLogsStoreContext);
  if (!store) throw new Error('useAgentLogsStore must be used inside AgentLogs');
  return store;
}
