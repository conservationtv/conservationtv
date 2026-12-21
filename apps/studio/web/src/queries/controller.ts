import { queryOptions } from '@tanstack/react-query';
import type { ControllerGetV1Output } from '@conservationtv/studio-sdk/versions';

import { api } from '@/lib/api';

// What the organisation's controller has decided (apps/studio/api/src/control): which agents are answering it, and for
// each network and output, which agent holds it, since when and why. It is asked for again whenever the controller
// says something changed (src/lib/controller-follow.ts), so nothing here refreshes by the clock.

export type Controller = ControllerGetV1Output;
export type Decision = Controller['decisions'][number];

export const controllerQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['controller', organisationId] as const,
    queryFn: async () => {
      const result = await api.organisations.controller.get.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result;
    }
  });

/** The last decision for each network and output, by its ID. */
export function decisionsOf(controller: Controller): Map<string, Decision> {
  return new Map(controller.decisions.map(decision => [decision.subjectId, decision]));
}
