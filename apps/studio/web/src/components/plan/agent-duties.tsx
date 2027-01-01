import type { FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { ArrowLineDownIcon, PaperPlaneTiltIcon } from '@phosphor-icons/react';
import type { Stream } from '@conservationtv/studio-sdk';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@conservationtv/ui/components/empty';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';
import { Link } from 'react-router';

import { useOrganisationId } from '@/hooks/use-organisation';
import { deviceListQueryOptions } from '@/queries/devices';
import { planQueryOptions, type AgentDuty, type Plan } from '@/queries/plan';
import { streamListQueryOptions } from '@/queries/streams';

// What an agent is doing, as the plan says (`organisations.plan.get`, `agents`): for each delivery that is its
// business, whether it serves it at the gateway it runs or sends it on, and what it takes it from. The plan's own
// words: nothing here names the software the agent runs to do it.

export interface AgentDutiesProps {
  agentId: string;
}

/** What an ID in a duty is called: a gateway, a camera, or the gateway of a delivery it reads. */
type DutyNames = ReadonlyMap<string, string>;

function dutyNamesOf(plan: Plan, streams: Stream[], devices: ReadonlyMap<string, string>): DutyNames {
  const gateways = new Map(plan.gateways.map(gateway => [gateway.id, gateway.name]));
  const deliveries = streams.flatMap(stream =>
    stream.exposures.map(exposure => [exposure.id, gateways.get(exposure.gatewayId) ?? 'another gateway'] as const)
  );
  return new Map([...devices, ...gateways, ...deliveries, ...streams.map(stream => [stream.id, stream.name] as const)]);
}

/** What a duty is, as a sentence that names each end: what the stream is taken from, and the gateway it goes to. */
function dutyText(duty: AgentDuty, names: DutyNames): string {
  const gateway = names.get(duty.gatewayId) ?? 'a gateway';
  const held = duty.does === 'hold';
  if (duty.source.kind === 'publisher') {
    return held ? `Serves at ${gateway} what is published to it` : `Sends what is published to it on to ${gateway}`;
  }
  const fallback = duty.source.kind === 'camera' ? 'its camera' : 'another gateway';
  const source = (duty.source.id === null ? undefined : names.get(duty.source.id)) ?? fallback;
  if (!held) return `Sends it from ${source} to ${gateway}`;
  return duty.source.kind === 'camera'
    ? `Pulls it from ${source} and serves it at ${gateway}`
    : `Takes it from ${source} and serves it at ${gateway}`;
}

/** The agent's duties, each as a row that leads to its stream. */
export const AgentDuties: FC<AgentDutiesProps> = ({ agentId }) => {
  const organisationId = useOrganisationId();
  const [planQuery, streamsQuery, devicesQuery] = useSuspenseQueries({
    queries: [
      planQueryOptions(organisationId),
      streamListQueryOptions(organisationId),
      deviceListQueryOptions(organisationId)
    ]
  });
  const mine = planQuery.data.agents.find(agent => agent.agentId === agentId);
  const devices = new Map(devicesQuery.data.map(device => [device.id, device.name]));
  const names = dutyNamesOf(planQuery.data, streamsQuery.data, devices);
  if (mine === undefined || mine.duties.length === 0) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>Nothing to serve or send</EmptyTitle>
          <EmptyDescription>
            {mine?.gatewayId
              ? 'No delivery that runs is this connector’s to serve or send.'
              : 'It runs no gateway: only its network’s active connector serves and sends streams.'}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <ItemGroup className="gap-2">
      {mine.duties.map(duty => (
        <DutyRow key={duty.deliveryId} duty={duty} names={names} />
      ))}
    </ItemGroup>
  );
};

interface DutyRowProps {
  duty: AgentDuty;
  names: DutyNames;
}

/** One duty: its stream, and what the agent does with it, each end named. It leads to the stream. */
const DutyRow: FC<DutyRowProps> = ({ duty, names }) => {
  const held = duty.does === 'hold';
  return (
    <Item variant="outline" size="sm" render={<Link to={`../../streams/${duty.streamId}`} relative="path" />}>
      <ItemMedia variant="icon">{held ? <ArrowLineDownIcon /> : <PaperPlaneTiltIcon />}</ItemMedia>
      <ItemContent>
        <ItemTitle>{names.get(duty.streamId) ?? 'A stream'}</ItemTitle>
        <ItemDescription>{dutyText(duty, names)}</ItemDescription>
      </ItemContent>
    </Item>
  );
};
