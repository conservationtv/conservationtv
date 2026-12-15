import type { FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@conservationtv/ui/components/table';

import type { Route } from './+types/relays';
import { LoadBar } from '@/components/load-bar';
import {
  Code,
  EmptyRow,
  Muted,
  Page,
  PageDescription,
  PageHeader,
  PageHeading,
  PageTitle,
  TableFrame
} from '@/components/page';
import { QueryBoundary } from '@/components/query-boundary';
import { ShareBar } from '@/components/share-bar';
import { Status, type Standing } from '@/components/status';
import { formatKbps, formatNumber } from '@/lib/format';
import { relayListQueryOptions, type Relay } from '@/queries/relays';

export const meta: Route.MetaFunction = () => [{ title: 'Relays · Gatekeeper admin' }];

/** How each relay state reads, and its tone. */
const STATES = {
  ok: { tone: 'ok', label: 'Within limits' },
  over_soft: { tone: 'warning', label: 'Over soft' },
  over_hard: { tone: 'failing', label: 'Over hard' },
  silent: { tone: 'quiet', label: 'Silent' },
  isolated: { tone: 'warning', label: 'Cut off from its peers' },
  draining: { tone: 'quiet', label: 'Draining' }
} satisfies Record<Relay['state'], Standing>;

/** What each limit a relay can be over is called, after "Over soft" or "Over hard". */
const LIMITS = {
  budget: 'budget',
  cpu: 'CPU limit',
  memory: 'memory limit'
} satisfies Record<NonNullable<Relay['limited_by']>, string>;

/** A relay's state in words: which limit it is over, where it is over one. */
const stateLabel = (relay: Relay) => {
  const state = STATES[relay.state];
  if (relay.state === 'silent' || relay.state === 'isolated' || relay.state === 'draining') return state.label;
  if (relay.limited_by === null) return state.label;
  return `${state.label} ${LIMITS[relay.limited_by]}`;
};

/** The MoQ relays gatekeeper places sessions on, read again every 10 seconds. */
const RelaysRoute: FC = () => {
  return (
    <Page>
      <PageHeader>
        <PageHeading>
          <PageTitle>Relays</PageTitle>
          <PageDescription>
            Each relay gatekeeper places sessions on: its capacity and budgets, the load it was last measured carrying
            (or, without a recent measure, what its open sessions are expected to), and whether it still revalidates
            them. A silent relay is left out of placement. Its machine&apos;s CPU and memory are read every minute and
            held to limits of their own: a relay over a soft limit is passed over while another has room, and nothing
            new goes to one over a hard limit.
          </PageDescription>
        </PageHeading>
      </PageHeader>
      <QueryBoundary>
        <RelayTable />
      </QueryBoundary>
    </Page>
  );
};

export default RelaysRoute;

const RelayTable: FC = () => {
  const relaysQuery = useSuspenseQuery(relayListQueryOptions());
  const relays = relaysQuery.data;
  if (relays.length === 0) return <EmptyRow>No relays are configured.</EmptyRow>;
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Node</TableHead>
            <TableHead>State</TableHead>
            <TableHead>Load</TableHead>
            <TableHead>CPU</TableHead>
            <TableHead>Memory</TableHead>
            <TableHead className="text-right">Capacity</TableHead>
            <TableHead className="text-right">Soft</TableHead>
            <TableHead className="text-right">Hard</TableHead>
            <TableHead className="text-right">Live sessions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {relays.map(relay => (
            <RelayRow key={relay.node} relay={relay} />
          ))}
        </TableBody>
      </Table>
    </TableFrame>
  );
};

interface RelayRowProps {
  relay: Relay;
}

const RelayRow: FC<RelayRowProps> = ({ relay }) => {
  const state = STATES[relay.state];
  return (
    <TableRow>
      <TableCell>
        <div className="flex flex-col gap-0.5">
          <Code>{relay.node}</Code>
          <Muted className="text-[0.6875rem]">{relay.url}</Muted>
        </div>
      </TableCell>
      <TableCell>
        <Status tone={state.tone}>{stateLabel(relay)}</Status>
      </TableCell>
      <TableCell>
        <LoadBar relay={relay} />
      </TableCell>
      <TableCell>
        {relay.machine === null ? (
          <Muted>Not read</Muted>
        ) : (
          <ShareBar label="CPU" share={relay.machine.cpu} {...relay.resource_limits.cpu} />
        )}
      </TableCell>
      <TableCell>
        {relay.machine === null ? (
          <Muted>Not read</Muted>
        ) : (
          <ShareBar label="Memory" share={relay.machine.memory} {...relay.resource_limits.memory} />
        )}
      </TableCell>
      <TableCell className="text-right tabular-nums">{formatKbps(relay.capacity_kbps)}</TableCell>
      <TableCell className="text-right tabular-nums">{formatKbps(relay.soft_budget_kbps)}</TableCell>
      <TableCell className="text-right tabular-nums">{formatKbps(relay.hard_budget_kbps)}</TableCell>
      <TableCell className="text-right tabular-nums">
        <Link
          to={{ pathname: '../sessions', search: `?node=${encodeURIComponent(relay.node)}` }}
          relative="path"
          className="underline underline-offset-2"
        >
          {formatNumber(relay.sessions)}
        </Link>
      </TableCell>
    </TableRow>
  );
};
