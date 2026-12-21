import { queryOptions } from '@tanstack/react-query';

import { askAgent } from '@/lib/agent-connection';

// What getting started asks of an agent directly, over iroh (src/lib/agent-connection.ts): whether it answers at all,
// which is how a new connector is known to be running, and, after a camera is added, to ask the studio for its
// configuration now rather than at its next poll. Agents older than an operation don't serve it: that is no failure
// here, only nothing to say. What it is doing meanwhile is streamed (src/components/agents/agent-activity.tsx).

/** How often an agent is asked whether it answers, while getting started waits on one. */
const ANSWERS_MS = 3_000;

/**
 * Whether the agent answers over iroh now (`status.get`): the sign that it is running and reachable, which its
 * record alone isn't. A failure is kept as its message, so the page can say why it is still waiting.
 */
export const agentAnswersQueryOptions = (organisationId: string, agentPublicId: string) =>
  queryOptions({
    queryKey: ['agent-direct', organisationId, agentPublicId, 'answers'] as const,
    queryFn: async () => {
      try {
        await askAgent(organisationId, agentPublicId, agent => agent.status.get.v1());
        return { answered: true as const };
      } catch (error) {
        return { answered: false as const, failure: error instanceof Error ? error.message : String(error) };
      }
    },
    staleTime: 0,
    gcTime: 0,
    refetchInterval: ANSWERS_MS
  });

/**
 * Ask the agent to fetch its configuration from the studio now (`configuration.refresh`), so a camera just added is
 * pulled from in moments rather than at its next poll. Best effort: an agent that can't be asked, or doesn't serve it,
 * still picks the camera up at that poll.
 */
export async function refreshAgentConfiguration(organisationId: string, agentPublicId: string): Promise<boolean> {
  try {
    await askAgent(organisationId, agentPublicId, agent => agent.configuration.refresh.v1());
    return true;
  } catch {
    return false;
  }
}
