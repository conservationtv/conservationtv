import { createContext, useContext } from 'react';
import type { Log } from '@conservationtv/agent-sdk';
import type { StoreFromStoreConfig } from '@xstate/store';

/** One line the agent logged, as its API gives it. */
export type AgentLogLine = Log['lines'][number];

export type AgentLogsLink = 'connecting' | 'following' | 'lost';

export type AgentLogsShowing = 'all' | 'problems';

interface AgentLogsContext {
  run: string | null;
  lines: AgentLogLine[];
  link: AgentLogsLink;
  failure: string | null;
  showing: AgentLogsShowing;
}

type HeardEvent = Log;

interface LostEvent {
  failure: string;
}

interface ShowEvent {
  showing: AgentLogsShowing;
}

const KEPT_LINES = 1_000;

const initialContext: AgentLogsContext = { run: null, lines: [], link: 'connecting', failure: null, showing: 'all' };

export const agentLogsStoreConfig = {
  context: initialContext,
  on: {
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

export const AgentLogsStoreContext = createContext<AgentLogsStore | null>(null);

export function useAgentLogsStore(): AgentLogsStore {
  const store = useContext(AgentLogsStoreContext);
  if (!store) throw new Error('useAgentLogsStore must be used inside AgentLogs');
  return store;
}
