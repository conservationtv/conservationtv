import type { FC, ReactNode } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import type { Topology } from '@conservationtv/studio-sdk';

import { Section } from '@/components/common/page';
import { OverviewBroadcastActions, OverviewBroadcastShow } from '@/components/overview/overview-broadcast';
import {
  Signal,
  SignalBroadcastLayer,
  SignalCanvas,
  SignalNarrow,
  SignalThings,
  SignalWide
} from '@/components/signal/signal';
import { signalSystemOf } from '@/components/signal/signal-from-topology';
import { SignalMapView } from '@/components/signal/signal-map-view';
import { SignalStackView } from '@/components/signal/signal-stack-view';
import { useSignalHoverPreview, type SignalColumnId, type SignalThing } from '@/components/signal/signal-things';
import { subjectStatusesOf } from '@/components/streams/topology';
import { useOrganisationId } from '@/hooks/use-organisation';
import { organisationStatusQueryOptions } from '@/queries/organisations';
import { topologyQueryOptions } from '@/queries/topology';

const PREVIEW_AFTER = 800;

function pagesOf(topology: Topology): Map<string, string> {
  const outputs = topology.outputs.flatMap(output =>
    [output.id, ...output.forwards.map(forward => forward.id)].map(id => [id, `outputs/${output.id}`] as const)
  );
  const cameras = topology.devices
    .filter(device => device.kind === 'camera')
    .map(device => [device.id, `cameras/${device.id}`] as const);
  const ingests = topology.streams.flatMap(stream =>
    stream.sourceDeviceId ? [[stream.sourceDeviceId, `streams/${stream.id}`] as const] : []
  );
  return new Map([...ingests.toReversed(), ...cameras, ...outputs]);
}

const COLUMN_PAGES = {
  channels: 'channels',
  broadcasts: 'outputs',
  sources: 'networks'
} satisfies Record<SignalColumnId, string>;

function pageOf(pages: Map<string, string>, thing: SignalThing): string | undefined {
  switch (thing.kind) {
    case 'column':
      return COLUMN_PAGES[thing.id];
    case 'gateway':
      return 'gateways';
    case 'agent':
      return `agents/${thing.id}`;
    default:
      return pages.get(thing.id);
  }
}

function pagesAndTopology(topology: Topology) {
  return { topology, pages: pagesOf(topology) };
}

export const OverviewSignal: FC = () => {
  const organisationId = useOrganisationId();
  const [topologyQuery, statusQuery] = useSuspenseQueries({
    queries: [
      { ...topologyQueryOptions(organisationId), select: pagesAndTopology, refetchInterval: 30_000 },
      { ...organisationStatusQueryOptions(organisationId), select: subjectStatusesOf }
    ]
  });
  const { topology, pages } = topologyQuery.data;
  const system = signalSystemOf(topology, statusQuery.data);
  if (system.broadcasts.length + system.cameras.length + system.ingests.length === 0) return null;
  const firstNetwork = system.networks.slice(0, 1).map(network => network.id);
  return (
    <Signal system={system} defaultOpen={firstNetwork}>
      <SignalBroadcastLayer actions={OverviewBroadcastActions} body={OverviewBroadcastShow}>
        <OverviewSignalLinks pages={pages}>
          <Section>
            <SignalCanvas className="flex-none p-0 lg:p-0">
              <SignalWide>
                <SignalMapView />
              </SignalWide>
              <SignalNarrow>
                <SignalStackView />
              </SignalNarrow>
            </SignalCanvas>
          </Section>
        </OverviewSignalLinks>
      </SignalBroadcastLayer>
    </Signal>
  );
};

interface OverviewSignalLinksProps {
  pages: Map<string, string>;
  children: ReactNode;
}

const OverviewSignalLinks: FC<OverviewSignalLinksProps> = ({ pages, children }) => {
  const organisationId = useOrganisationId();
  const navigate = useNavigate();
  const preview = useSignalHoverPreview(PREVIEW_AFTER);
  return (
    <SignalThings
      props={thing => {
        const page = pageOf(pages, thing);
        if (page === undefined) return preview(thing);
        const href = `/organisations/${organisationId}/${page}`;
        return {
          ...preview(thing),
          role: 'link',
          onClick: event => {
            if (event.metaKey || event.ctrlKey) window.open(href, '_blank', 'noopener');
            else void navigate(href);
          }
        };
      }}
    >
      {children}
    </SignalThings>
  );
};
