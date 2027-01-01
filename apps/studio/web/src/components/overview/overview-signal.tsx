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
import { controllerQueryOptions, decisionsOf } from '@/queries/controller';
import { organisationStatusQueryOptions } from '@/queries/organisations';
import { topologyQueryOptions } from '@/queries/topology';

// The organisation's signal on its overview: how it runs from the cameras, through the shows that place them and the
// outputs following those, to the channels the outputs go out to, as it stands. Read-only: the signal view with no
// editing composed on. With no section navigation, it is the way to the organisation's pages: resting the pointer on a
// thing previews its path; pressing it opens its page; pressing a network opens it; a column's name opens its list.
// A broadcast's card carries its show's layout, operated in place (overview-broadcast.tsx).

/** How long the pointer rests on a thing before its path is previewed, in milliseconds. */
const PREVIEW_AFTER = 800;

/**
 * Where each thing on the view has its page, under the organisation, by its id: a broadcast its output's; a channel the
 * output it's forwarded from (there's no page for a channel alone); a camera its own; any other source the first
 * stream from it.
 */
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
  // A later entry wins: a camera's own page over its streams', and an ingest's first stream over its others.
  return new Map([...ingests.toReversed(), ...cameras, ...outputs]);
}

/** Where each column's things are listed: a broadcast is an output; the sources, by the networks they're on. */
const COLUMN_PAGES = {
  channels: 'channels',
  broadcasts: 'outputs',
  sources: 'networks'
} satisfies Record<SignalColumnId, string>;

/** Where a thing has its page, under the organisation, if it has one. */
function pageOf(pages: Map<string, string>, thing: SignalThing): string | undefined {
  switch (thing.kind) {
    case 'column':
      return COLUMN_PAGES[thing.id];
    // There's no page for a gateway alone.
    case 'gateway':
      return 'gateways';
    case 'agent':
      return `connectors/${thing.id}`;
    default:
      return pages.get(thing.id);
  }
}

/** The topology, and what each thing on the view links to. */
function pagesAndTopology(topology: Topology) {
  return { topology, pages: pagesOf(topology) };
}

/** Nothing, for an organisation with nothing to draw yet: its setup steps say what comes first. */
export const OverviewSignal: FC = () => {
  const organisationId = useOrganisationId();
  // What it links to is worked out once a refresh of the topology; how each thing is doing, from the organisation's
  // status; who holds each network and output and why, from its controller. All are asked for again the moment the
  // controller says something changed, which the organisation's layout follows it for.
  const [topologyQuery, statusQuery, controllerQuery] = useSuspenseQueries({
    queries: [
      { ...topologyQueryOptions(organisationId), select: pagesAndTopology },
      { ...organisationStatusQueryOptions(organisationId), select: subjectStatusesOf },
      { ...controllerQueryOptions(organisationId), select: decisionsOf }
    ]
  });
  const { topology, pages } = topologyQuery.data;
  const system = signalSystemOf(topology, statusQuery.data, controllerQuery.data);
  if (system.broadcasts.length + system.cameras.length + system.ingests.length === 0) return null;
  // The first network open to begin with, so its cameras are on show; any other opens on a press.
  const firstNetwork = system.networks.slice(0, 1).map(network => network.id);
  return (
    <Signal system={system} defaultOpen={firstNetwork}>
      <SignalBroadcastLayer actions={OverviewBroadcastActions} body={OverviewBroadcastShow}>
        <OverviewSignalLinks pages={pages}>
          <Section>
            <SignalCanvas className="flex-none p-0 lg:p-0">
              {/* The map where the section has room for it, the stack where it hasn't: by its own width, not the window's. */}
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
  /** Each thing's page, under the organisation, by its id. */
  pages: Map<string, string>;
  children: ReactNode;
}

/**
 * What the overview's things do: resting on one previews its path, and pressing one opens its page (in a new tab, with
 * the platform's modifier). A thing with no page only previews. What's drawn around the path opens a page too: a
 * column's name its list, a gateway's rail the gateways, a network's agent the agent's own.
 */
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
