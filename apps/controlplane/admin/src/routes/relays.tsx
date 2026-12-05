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
import { Status, type Standing } from '@/components/status';
import { formatKbps, formatNumber } from '@/lib/format';
import { relayListQueryOptions, type Relay } from '@/queries/relays';

export const meta: Route.MetaFunction = () => [{ title: 'Relays · Gatekeeper admin' }];

/** How each relay state reads, and its tone. */
const STATES = {
  ok: { tone: 'ok', label: 'Within budget' },
  over_soft: { tone: 'warning', label: 'Over soft budget' },
  over_hard: { tone: 'failing', label: 'Over hard budget' },
  silent: { tone: 'quiet', label: 'Silent' }
} satisfies Record<Relay['state'], Standing>;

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
            them. A silent relay is left out of placement.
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
        <Status tone={state.tone}>{state.label}</Status>
      </TableCell>
      <TableCell>
        <LoadBar relay={relay} />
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
