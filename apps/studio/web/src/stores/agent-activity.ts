import { createContext, useContext } from 'react';
import type { ActivitySnapshot } from '@conservationtv/agent-sdk';
import type { StoreFromStoreConfig } from '@xstate/store';

// What a page has heard of what an agent is doing while it follows it (src/components/agents/agent-activity-stream.ts):
// the latest snapshot of its downloads and runtimes, and whether it is still being heard. Not a query: the agent says
// when something changes, and nothing is kept between visits.

/**
 * Where following is: asking for the stream, hearing it, cut off and about to ask again, or given up on because the
 * agent is too old to say.
 */
export type AgentActivityLink = 'connecting' | 'following' | 'lost' | 'unsupported';

interface AgentActivityContext {
  /** What the agent last said it is doing, or null before it has. */
  snapshot: ActivitySnapshot | null;
  link: AgentActivityLink;
  /** Why the stream was lost, while it is. */
  failure: string | null;
}

interface LostEvent {
  failure: string;
}

const initialContext: AgentActivityContext = { snapshot: null, link: 'connecting', failure: null };

export const agentActivityStoreConfig = {
  context: initialContext,
  on: {
    /** What the agent is doing now, in place of what it was. */
    heard: (context: AgentActivityContext, event: ActivitySnapshot): AgentActivityContext => ({
      ...context,
      snapshot: event,
      link: 'following',
      failure: null
    }),
    lost: (context: AgentActivityContext, event: LostEvent): AgentActivityContext => ({
      ...context,
      link: 'lost',
      failure: event.failure
    }),
    unsupported: (context: AgentActivityContext): AgentActivityContext => ({ ...context, link: 'unsupported' })
  }
};

export type AgentActivityStore = StoreFromStoreConfig<typeof agentActivityStoreConfig>;

/** One store per agent followed, created by AgentActivity and shared with its parts. */
export const AgentActivityStoreContext = createContext<AgentActivityStore | null>(null);

export function useAgentActivityStore(): AgentActivityStore {
  const store = useContext(AgentActivityStoreContext);
  if (!store) throw new Error('useAgentActivityStore must be used inside AgentActivity');
  return store;
}
