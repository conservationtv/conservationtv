import type { FC, ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import type { Device, Network } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';

import { LegNote } from '@/components/plan/leg-note';
import type { PlanNames } from '@/components/plan/words';
import type { ListedGateway } from '@/components/streams/stream-detail';
import { TopologyDiagram } from '@/components/streams/stream-topology';
import { layoutTopology, type NodeStatus } from '@/components/streams/topology';
import { useOrganisationId } from '@/hooks/use-organisation';
import { streamProposalQueryOptions, type StreamAsk } from '@/queries/plan';

// What a stream will be made with, before it is made, as the API proposes it (`organisations.plan.propose`): the same
// answer making it acts on, so nothing here decides what feeds a delivery or who sends it. Each part reads the one
// proposal from the cache.
//
//   <StreamProposalDiagram ask={ask} … />   the deliveries, drawn as the stream's page will draw them
//   <StreamProposalSummary ask={ask} … />   each in words: who sends it and from what, or why it could not run
//   <StreamProposalSubmit ask={ask} … />    the form's button, off while making the stream would be refused
//   <ProposedLegNote ask={ask} gatewayId />  one delivery's part of that, beside the gateway that chooses it

export interface StreamProposalDiagramProps {
  ask: StreamAsk;
  devices: Device[];
  gateways: ListedGateway[];
  networks: Network[];
}

/** The proposal drawn as the stream's page will draw it, each proposed delivery standing in by its gateway's ID. */
export const StreamProposalDiagram: FC<StreamProposalDiagramProps> = ({ ask, devices, gateways, networks }) => {
  const organisationId = useOrganisationId();
  const proposalQuery = useSuspenseQuery(streamProposalQueryOptions(organisationId, ask));
  const stream = {
    sourceDeviceId: ask.sourceDeviceId,
    exposures: proposalQuery.data.deliveries.map(delivery => ({
      id: delivery.gatewayId,
      gatewayId: delivery.gatewayId,
      upstreamExposureId: delivery.feedGatewayId
    })),
    recorders: []
  };
  const topology = layoutTopology({ stream, devices, gateways, networks });
  if (topology.nodes.length === 0) {
    return (
      <p className="text-custom-13 text-muted-foreground">
        Choose a camera or where it goes, and how it will be delivered is drawn here.
      </p>
    );
  }
  // Nothing has reported about a stream that doesn't exist yet.
  const statuses = new Map<string, NodeStatus>(topology.nodes.map(node => [node.id, 'unknown']));
  return (
    <div className="rounded-xl border border-border p-5">
      <TopologyDiagram topology={topology} statuses={statuses} />
    </div>
  );
};

export interface StreamProposalSummaryProps {
  ask: StreamAsk;
  names: PlanNames;
}

/** Each delivery to be made, in words: its gateway, then what the plan says of it. */
export const StreamProposalSummary: FC<StreamProposalSummaryProps> = ({ ask, names }) => {
  const organisationId = useOrganisationId();
  const proposalQuery = useSuspenseQuery(streamProposalQueryOptions(organisationId, ask));
  const { deliveries, legs } = proposalQuery.data;
  if (deliveries.length === 0) return null;
  return (
    <ul className="flex flex-col gap-2 text-custom-13 text-custom-text-secondary">
      {deliveries.map(delivery => (
        <li key={delivery.gatewayId} className="flex flex-col gap-0.5">
          <span className="text-foreground">{names.get(delivery.gatewayId) ?? 'Unknown gateway'}</span>
          <LegNote leg={legs.find(leg => leg.id === delivery.gatewayId)} names={names} />
        </li>
      ))}
    </ul>
  );
};

export interface StreamProposalSubmitProps {
  ask: StreamAsk;
  loading: boolean;
  children: ReactNode;
}

/** The form's submit button: off while the plan says making the stream as asked would be refused. */
export const StreamProposalSubmit: FC<StreamProposalSubmitProps> = ({ ask, loading, children }) => {
  const organisationId = useOrganisationId();
  const proposalQuery = useSuspenseQuery(streamProposalQueryOptions(organisationId, ask));
  return (
    <Button type="submit" loading={loading} disabled={proposalQuery.data.refusal !== null}>
      {children}
    </Button>
  );
};
