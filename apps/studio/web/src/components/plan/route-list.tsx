import type { FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { BroadcastIcon, BrowserIcon } from '@phosphor-icons/react';
import { protocolLabelOf } from '@conservationtv/protocols';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';

import type { PlanNames } from '@/components/plan/words';
import { useOrganisationId } from '@/hooks/use-organisation';
import { outputListQueryOptions } from '@/queries/outputs';
import { planQueryOptions, routesOf, type Plan, type PlanRoute } from '@/queries/plan';

// Who can read a stream, as the plan says (queries/plan.ts): a member's browser, then each output that has an agent,
// with the delivery each would read and by which protocol, or why it can read none. It is the same choice the API
// makes when one of them connects, so a stream that cannot be watched says so here before anyone tries.

/** Why a reader can read none of a stream's deliveries. */
const UNREAD = {
  undelivered: 'The stream is not delivered anywhere.',
  unreachable: 'Every delivery is on a network it is not on, or at a gateway other than the one it reads from.',
  unplayable: 'The deliveries it reaches are read only by protocols it cannot play.'
} satisfies Record<NonNullable<PlanRoute['reason']>, string>;

/** What a route comes to, as a sentence. */
function routeText(route: PlanRoute, names: PlanNames): string {
  if (route.reason !== null) return UNREAD[route.reason];
  const delivery = route.deliveryId === null ? undefined : names.get(route.deliveryId);
  const protocol = route.protocol === null ? '' : ` by ${protocolLabelOf(route.protocol)}`;
  return `Reads it from ${delivery ?? 'a delivery'}${protocol}.`;
}

export interface RouteListProps {
  streamId: string;
  names: PlanNames;
}

/** Each reader of the stream, and how it reads it or why it cannot. */
export const RouteList: FC<RouteListProps> = ({ streamId, names }) => {
  const organisationId = useOrganisationId();
  const [routesQuery, outputsQuery] = useSuspenseQueries({
    queries: [
      { ...planQueryOptions(organisationId), select: (plan: Plan) => routesOf(plan, streamId) },
      outputListQueryOptions(organisationId)
    ]
  });
  const outputName = (id: string | null) => outputsQuery.data.find(output => output.id === id)?.name ?? 'An output';
  return (
    <ItemGroup className="gap-2">
      {routesQuery.data.map(route => (
        <Item key={`${route.reader.kind}:${route.reader.id}`} variant="outline" size="sm">
          <ItemMedia variant="icon">{route.reader.kind === 'browser' ? <BrowserIcon /> : <BroadcastIcon />}</ItemMedia>
          <ItemContent>
            <ItemTitle>
              {route.reader.kind === 'browser' ? 'A member’s browser' : outputName(route.reader.id)}
            </ItemTitle>
            <ItemDescription className={route.reason === null ? undefined : 'text-destructive'}>
              {routeText(route, names)}
            </ItemDescription>
          </ItemContent>
        </Item>
      ))}
    </ItemGroup>
  );
};
