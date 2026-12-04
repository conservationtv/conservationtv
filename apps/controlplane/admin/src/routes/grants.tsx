import { useState, type FC } from 'react';
import { useSuspenseInfiniteQuery } from '@tanstack/react-query';
import { Badge } from '@conservationtv/ui/components/badge';
import { Button } from '@conservationtv/ui/components/button';
import { NativeSelectOption } from '@conservationtv/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@conservationtv/ui/components/table';

import type { Route } from './+types/grants';
import { Confirm, ConfirmAction, ConfirmContent, ConfirmTrigger } from '@/components/confirm';
import { FilterInput, FilterSelect, Filters } from '@/components/filters';
import { useFilter, useFilterKey } from '@/hooks/use-filter';
import {
  Code,
  EmptyRow,
  Muted,
  Page,
  PageActions,
  PageDescription,
  PageHeader,
  PageHeading,
  PageTitle,
  TableFrame
} from '@/components/page';
import { QueryBoundary } from '@/components/query-boundary';
import { RevokeMatchingDialog } from '@/components/revoke-matching-dialog';
import { Status, type Standing } from '@/components/status';
import { formatDateTime, formatRelative } from '@/lib/format';
import {
  grantListQueryOptions,
  useRevokeGrant,
  type Grant,
  type GrantFilter,
  type GrantStatus
} from '@/queries/grants';

export const meta: Route.MetaFunction = () => [{ title: 'Grants · Gatekeeper admin' }];

const STATUSES = ['active', 'revoked', 'expired', 'all'] as const satisfies readonly GrantStatus[];

/** `?status=` as the API takes it, or the API's own default (active) for anything else. */
function grantStatus(value: string | undefined): GrantStatus {
  return STATUSES.find(status => status === value) ?? 'active';
}

/**
 * Grant audit records, newest first, filtered by `?namespace=`, `?organisation=`, `?subject=` and `?status=`, a page at
 * a time. Revoking one ends it at once for Iroh and at its next revalidation for MoQ.
 */
const GrantsRoute: FC = () => {
  const namespace = useFilter('namespace');
  const organisation = useFilter('organisation');
  const subject = useFilter('subject');
  const status = useFilter('status');
  const filterKey = useFilterKey();
  const filter: GrantFilter = { namespace, organisation, subject, status: grantStatus(status) };
  return (
    <Page>
      <PageHeader>
        <PageHeading>
          <PageTitle>Grants</PageTitle>
          <PageDescription>
            Every exchange of a consumer token for credentials, newest first: what each subject was granted, on which
            relay, and until when.
          </PageDescription>
        </PageHeading>
        <PageActions>
          <RevokeMatchingDialog key={filterKey} namespace={namespace} organisation={organisation} subject={subject} />
        </PageActions>
      </PageHeader>
      <Filters>
        <FilterInput name="namespace" label="Namespace" placeholder="Any" />
        <FilterInput name="organisation" label="Organisation" placeholder="Any" />
        <FilterInput name="subject" label="Subject" placeholder="Any" />
        <FilterSelect name="status" label="Status" defaultValue="active">
          <NativeSelectOption value="active">Active</NativeSelectOption>
          <NativeSelectOption value="revoked">Revoked</NativeSelectOption>
          <NativeSelectOption value="expired">Expired</NativeSelectOption>
          <NativeSelectOption value="all">All</NativeSelectOption>
        </FilterSelect>
      </Filters>
      <QueryBoundary key={filterKey}>
        <GrantTable filter={filter} />
      </QueryBoundary>
    </Page>
  );
};

export default GrantsRoute;

interface GrantTableProps {
  filter: GrantFilter;
}

const GrantTable: FC<GrantTableProps> = ({ filter }) => {
  const grantsQuery = useSuspenseInfiniteQuery(grantListQueryOptions(filter));
  const grants = grantsQuery.data.pages.flat();
  if (grants.length === 0) return <EmptyRow>No grants match.</EmptyRow>;
  return (
    <div className="flex flex-col gap-3">
      <TableFrame>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Grant</TableHead>
              <TableHead>Tenant</TableHead>
              <TableHead>Subject</TableHead>
              <TableHead>Credentials</TableHead>
              <TableHead>Issued</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {grants.map(grant => (
              <GrantRow key={grant.id} grant={grant} />
            ))}
          </TableBody>
        </Table>
      </TableFrame>
      {grantsQuery.hasNextPage && (
        <Button
          variant="outline"
          className="self-center"
          loading={grantsQuery.isFetchingNextPage}
          onClick={() => grantsQuery.fetchNextPage()}
        >
          Load more
        </Button>
      )}
    </div>
  );
};

/** Whether a grant still admits: revoked, past its expiry, or active. */
function standing(grant: Grant, now: number): Standing {
  if (grant.revoked_at !== null) return { tone: 'failing', label: `Revoked by ${grant.revoked_by ?? 'unknown'}` };
  if (Date.parse(grant.expires_at) < now) return { tone: 'quiet', label: 'Expired' };
  return { tone: 'ok', label: `Expires ${formatRelative(grant.expires_at, now)}` };
}

interface GrantRowProps {
  grant: Grant;
}

/**
 * One grant: its tenant (an organisation, or none for a grant outside one), the credentials it carried (MoQ, with its
 * root, node and kind, and/or Iroh), and whether it still admits. Only an active grant can be revoked. Times are read
 * against the moment the row first rendered, so they stay put as it renders again.
 */
const GrantRow: FC<GrantRowProps> = ({ grant }) => {
  const [now] = useState(Date.now);
  const state = standing(grant, now);
  const revocable = grant.revoked_at === null && Date.parse(grant.expires_at) >= now;
  return (
    <TableRow>
      <TableCell>
        <Code>{grant.id}</Code>
      </TableCell>
      <TableCell>
        <div className="flex flex-col gap-0.5">
          <span>{grant.organisation ?? <Muted>No organisation</Muted>}</span>
          <Muted className="text-[0.6875rem]">{grant.namespace}</Muted>
        </div>
      </TableCell>
      <TableCell className="max-w-48 truncate" title={grant.subject}>
        <Code>{grant.subject}</Code>
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap gap-1">
          {grant.moq && (
            <Badge variant="outline" title={`${grant.moq.root} on ${grant.moq.node ?? 'no node'}`}>
              MoQ {grant.moq.kind ?? ''}
            </Badge>
          )}
          {grant.iroh_endpoint_id && <Badge variant="outline">Iroh</Badge>}
        </div>
      </TableCell>
      <TableCell title={formatDateTime(grant.issued_at)}>{formatRelative(grant.issued_at, now)}</TableCell>
      <TableCell>
        <Status tone={state.tone} title={formatDateTime(grant.revoked_at ?? grant.expires_at)}>
          {state.label}
        </Status>
      </TableCell>
      <TableCell className="text-right">{revocable && <RevokeGrant id={grant.id} />}</TableCell>
    </TableRow>
  );
};

interface RevokeGrantProps {
  id: string;
}

const RevokeGrant: FC<RevokeGrantProps> = ({ id }) => {
  const revoke = useRevokeGrant();
  const [open, setOpen] = useState(false);
  return (
    <Confirm open={open} onOpenChange={setOpen}>
      <ConfirmTrigger>Revoke</ConfirmTrigger>
      <ConfirmContent
        title="Revoke this grant?"
        description={
          <>
            <Code>{id}</Code>’s Iroh lease stops admitting at once, and its MoQ sessions close at their next
            revalidation. Its holder has to exchange for a new grant.
          </>
        }
        error={revoke.error}
      >
        <ConfirmAction
          pending={revoke.isPending}
          onConfirm={() => revoke.mutate(id, { onSuccess: () => setOpen(false) })}
        >
          Revoke
        </ConfirmAction>
      </ConfirmContent>
    </Confirm>
  );
};
