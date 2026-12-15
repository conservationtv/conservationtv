import type { FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@conservationtv/ui/components/table';

import type { Route } from './+types/iroh';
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
import { Status } from '@/components/status';
import { formatKbps, formatNumber, formatRelative } from '@/lib/format';
import { irohQueryOptions, type IrohRelay } from '@/queries/iroh';

export const meta: Route.MetaFunction = () => [{ title: 'Iroh relays · Gatekeeper admin' }];

/** The Iroh relays devices find each other through, read again every 10 seconds. */
const IrohRoute: FC = () => {
  return (
    <Page>
      <PageHeader>
        <PageHeading>
          <PageTitle>Iroh relays</PageTitle>
          <PageDescription>
            Devices find each other through one Iroh relay at a time: every device is given the same address, which
            resolves to the relay in use. The others stand by and admit nobody. When the one in use stops answering,
            gatekeeper moves the address to a relay that does, and it stays there. Each relay&apos;s endpoints and
            traffic, and its machine&apos;s CPU and memory, are read every minute.
          </PageDescription>
        </PageHeading>
      </PageHeader>
      <QueryBoundary>
        <IrohSummary />
        <IrohRelayTable />
      </QueryBoundary>
    </Page>
  );
};

export default IrohRoute;

/** The address every device is given, and how many leases admit a device to it now. */
const IrohSummary: FC = () => {
  const irohQuery = useSuspenseQuery(irohQueryOptions());
  const iroh = irohQuery.data;
  return (
    <p className="text-custom-13 text-custom-text-secondary">
      Devices are given <Code>{iroh.url}</Code>. {formatNumber(iroh.leases)}{' '}
      {iroh.leases === 1 ? 'lease admits a device' : 'leases admit devices'} to it now.
    </p>
  );
};

const IrohRelayTable: FC = () => {
  const irohQuery = useSuspenseQuery(irohQueryOptions());
  const relays = irohQuery.data.relays;
  if (relays.length === 0) return <EmptyRow>One relay, at that address: there are none to move between.</EmptyRow>;
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Node</TableHead>
            <TableHead>State</TableHead>
            <TableHead className="text-right">Endpoints</TableHead>
            <TableHead className="text-right">Traffic</TableHead>
            <TableHead>CPU</TableHead>
            <TableHead>Memory</TableHead>
            <TableHead>Read</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {relays.map(relay => (
            <IrohRelayRow key={relay.node} relay={relay} />
          ))}
        </TableBody>
      </Table>
    </TableFrame>
  );
};

interface IrohRelayRowProps {
  relay: IrohRelay;
}

const IrohRelayRow: FC<IrohRelayRowProps> = ({ relay }) => {
  // Each reading has its own cell, and each cell says so where there is no recent reading rather than showing nothing.
  return (
    <TableRow>
      <TableCell>
        <div className="flex flex-col gap-0.5">
          <Code>{relay.node}</Code>
          <Muted className="text-[0.6875rem]">{relay.url}</Muted>
        </div>
      </TableCell>
      <TableCell>
        <IrohRelayState relay={relay} />
      </TableCell>
      <TableCell className="text-right tabular-nums">
        {relay.clients === null ? <Muted>Not read</Muted> : formatNumber(relay.clients)}
      </TableCell>
      <TableCell className="text-right tabular-nums">
        {relay.kbps === null ? <Muted>—</Muted> : formatKbps(relay.kbps)}
      </TableCell>
      <TableCell>
        {relay.machine === null ? <Muted>Not read</Muted> : <ShareBar label="CPU" share={relay.machine.cpu} />}
      </TableCell>
      <TableCell>
        {relay.machine === null ? <Muted>Not read</Muted> : <ShareBar label="Memory" share={relay.machine.memory} />}
      </TableCell>
      <TableCell>
        {relay.read_at === null ? <Muted>—</Muted> : <Muted>{formatRelative(relay.read_at)}</Muted>}
      </TableCell>
    </TableRow>
  );
};

/** Whether a relay is the one in use, and since when if it took over from another, or standing by. */
const IrohRelayState: FC<IrohRelayRowProps> = ({ relay }) => {
  if (!relay.in_use) return <Status tone="quiet">Standing by</Status>;
  return (
    <div className="flex flex-col gap-0.5">
      <Status tone="ok">In use</Status>
      {relay.in_use_since === null ? null : (
        <Muted className="text-[0.6875rem]">took over {formatRelative(relay.in_use_since)}</Muted>
      )}
    </div>
  );
};
