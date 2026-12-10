import type { FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import type { AdminUsageGetInput } from '@conservationtv/controlplane-sdk';
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow
} from '@conservationtv/ui/components/table';

import type { Route } from './+types/usage';
import { FilterInput, Filters } from '@/components/filters';
import { useFilter, useFilterKey } from '@/hooks/use-filter';
import {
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
import { currentMonth, formatBytes, formatNumber } from '@/lib/format';
import { usageQueryOptions, type OrganisationUsage } from '@/queries/usage';

export const meta: Route.MetaFunction = () => [{ title: 'Usage · Gatekeeper admin' }];

/** What every organisation's usage adds up to. */
function totalOf(organisations: OrganisationUsage[]) {
  return organisations.reduce(
    (total, entry) => ({
      bytesSent: total.bytesSent + entry.bytes_sent,
      bytesReceived: total.bytesReceived + entry.bytes_received,
      meteredSent: total.meteredSent + entry.metered_bytes_sent,
      meteredReceived: total.meteredReceived + entry.metered_bytes_received,
      minutes: total.minutes + entry.minutes,
      sessions: total.sessions + entry.sessions
    }),
    { bytesSent: 0, bytesReceived: 0, meteredSent: 0, meteredReceived: 0, minutes: 0, sessions: 0 }
  );
}

/** Each organisation's usage for a calendar month (UTC), by `?month=` (this month by default) and `?namespace=`. */
const UsageRoute: FC = () => {
  const month = useFilter('month');
  const namespace = useFilter('namespace');
  const filterKey = useFilterKey();
  const filter: AdminUsageGetInput = { month: month ?? currentMonth(), namespace };
  return (
    <Page>
      <PageHeader>
        <PageHeading>
          <PageTitle>Usage</PageTitle>
          <PageDescription>
            Bytes, minutes and sessions per organisation for a calendar month in UTC, from the sessions that ended in
            it. Sessions still open count once they end. Metered bytes are what the relays counted of each
            organisation&apos;s traffic every minute, open and lost sessions included.
          </PageDescription>
        </PageHeading>
      </PageHeader>
      <Filters>
        <FilterInput name="month" label="Month" type="month" defaultValue={filter.month} />
        <FilterInput name="namespace" label="Namespace" placeholder="Any" />
      </Filters>
      <QueryBoundary key={filterKey}>
        <UsageTable filter={filter} />
      </QueryBoundary>
    </Page>
  );
};

export default UsageRoute;

interface UsageTableProps {
  filter: AdminUsageGetInput;
}

const UsageTable: FC<UsageTableProps> = ({ filter }) => {
  const usageQuery = useSuspenseQuery(usageQueryOptions(filter));
  const { month, organisations } = usageQuery.data;
  if (organisations.length === 0) return <EmptyRow>No usage in {month}.</EmptyRow>;
  const total = totalOf(organisations);
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Organisation</TableHead>
            <TableHead className="text-right">Sent</TableHead>
            <TableHead className="text-right">Received</TableHead>
            <TableHead className="text-right">Metered sent</TableHead>
            <TableHead className="text-right">Metered received</TableHead>
            <TableHead className="text-right">Minutes</TableHead>
            <TableHead className="text-right">Sessions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {organisations.map(entry => (
            <TableRow key={`${entry.namespace}/${entry.organisation}`}>
              <TableCell>
                <div className="flex flex-col gap-0.5">
                  <span>{entry.organisation}</span>
                  <Muted className="text-[0.6875rem]">{entry.namespace}</Muted>
                </div>
              </TableCell>
              <TableCell className="text-right tabular-nums">{formatBytes(entry.bytes_sent)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatBytes(entry.bytes_received)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatBytes(entry.metered_bytes_sent)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatBytes(entry.metered_bytes_received)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(entry.minutes)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(entry.sessions)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell>Total for {month}</TableCell>
            <TableCell className="text-right tabular-nums">{formatBytes(total.bytesSent)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatBytes(total.bytesReceived)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatBytes(total.meteredSent)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatBytes(total.meteredReceived)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatNumber(Math.round(total.minutes))}</TableCell>
            <TableCell className="text-right tabular-nums">{formatNumber(total.sessions)}</TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    </TableFrame>
  );
};
