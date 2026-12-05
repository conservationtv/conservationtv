import type { FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import type { AdminSessionListInput } from '@conservationtv/controlplane-sdk';
import { Badge } from '@conservationtv/ui/components/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@conservationtv/ui/components/table';

import type { Route } from './+types/sessions';
import { FilterInput, Filters } from '@/components/filters';
import { useFilter, useFilterKey } from '@/hooks/use-filter';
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
import { Status } from '@/components/status';
import { formatDateTime, formatKbps, formatRelative } from '@/lib/format';
import { sessionListQueryOptions, type Session } from '@/queries/sessions';

export const meta: Route.MetaFunction = () => [{ title: 'Sessions · Gatekeeper admin' }];

/** The most sessions read at once: the API's limit. */
const SESSION_LIMIT = 500;

/** The ledger's open MoQ sessions, newest first, filtered by `?namespace=`, `?organisation=` and `?node=`. */
const SessionsRoute: FC = () => {
  const namespace = useFilter('namespace');
  const organisation = useFilter('organisation');
  const node = useFilter('node');
  const filterKey = useFilterKey();
  const filter: AdminSessionListInput = { namespace, organisation, node, limit: SESSION_LIMIT };
  return (
    <Page>
      <PageHeader>
        <PageHeading>
          <PageTitle>Sessions</PageTitle>
          <PageDescription>
            The MoQ sessions open now, newest first. One that has stopped revalidating no longer counts against its
            relay or its organisation’s quotas, and closes once its relay notices.
          </PageDescription>
        </PageHeading>
      </PageHeader>
      <Filters>
        <FilterInput name="namespace" label="Namespace" placeholder="staging" />
        <FilterInput name="organisation" label="Organisation" placeholder="Any" />
        <FilterInput name="node" label="Node" placeholder="Any" />
      </Filters>
      <QueryBoundary key={filterKey}>
        <SessionTable filter={filter} />
      </QueryBoundary>
    </Page>
  );
};

export default SessionsRoute;

interface SessionTableProps {
  filter: AdminSessionListInput;
}

const SessionTable: FC<SessionTableProps> = ({ filter }) => {
  const sessionsQuery = useSuspenseQuery(sessionListQueryOptions(filter));
  const sessions = sessionsQuery.data;
  if (sessions.length === 0) return <EmptyRow>No sessions are open{filter.node ? ' on this node' : ''}.</EmptyRow>;
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Tenant</TableHead>
            <TableHead>Path</TableHead>
            <TableHead>Kind</TableHead>
            <TableHead className="text-right">Expected</TableHead>
            <TableHead>Node</TableHead>
            <TableHead>Live</TableHead>
            <TableHead>Connected</TableHead>
            <TableHead>Last seen</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sessions.map(session => (
            <SessionRow key={`${session.node}/${session.id}`} session={session} />
          ))}
        </TableBody>
      </Table>
      {sessions.length === filter.limit && (
        <EmptyRow className="border-t border-border py-3">
          Showing the newest {filter.limit}. Filter to see the others.
        </EmptyRow>
      )}
    </TableFrame>
  );
};

interface SessionRowProps {
  session: Session;
}

/**
 * One session. A session gatekeeper didn't grant (a relay's own peer or stats reader) has no namespace or
 * organisation, which it says instead; one that has stopped revalidating is stale.
 */
const SessionRow: FC<SessionRowProps> = ({ session }) => {
  return (
    <TableRow>
      <TableCell>
        <div className="flex flex-col gap-0.5">
          <span>{session.organisation ?? <Muted>No organisation</Muted>}</span>
          <Muted className="text-[0.6875rem]">{session.namespace ?? 'No namespace'}</Muted>
        </div>
      </TableCell>
      <TableCell className="max-w-64 truncate" title={session.path}>
        <Code>{session.path}</Code>
      </TableCell>
      <TableCell>
        <Badge variant="outline">{session.kind}</Badge>
      </TableCell>
      <TableCell className="text-right tabular-nums">{formatKbps(session.weight_kbps)}</TableCell>
      <TableCell>
        <Code>{session.node}</Code>
      </TableCell>
      <TableCell>
        <Status tone={session.live ? 'ok' : 'quiet'}>{session.live ? 'Live' : 'Stale'}</Status>
      </TableCell>
      <TableCell title={formatDateTime(session.connected_at)}>{formatRelative(session.connected_at)}</TableCell>
      <TableCell title={formatDateTime(session.last_seen_at)}>{formatRelative(session.last_seen_at)}</TableCell>
    </TableRow>
  );
};
