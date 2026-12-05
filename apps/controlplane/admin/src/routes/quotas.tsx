import { useState, type FC, type ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { PlusIcon } from '@phosphor-icons/react';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@conservationtv/ui/components/table';
import { cn } from '@conservationtv/ui/lib/utils';

import type { Route } from './+types/quotas';
import { Confirm, ConfirmAction, ConfirmContent, ConfirmTrigger } from '@/components/confirm';
import { FilterInput, Filters } from '@/components/filters';
import { useFilter, useFilterKey } from '@/hooks/use-filter';
import {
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
import { QuotaDialog } from '@/components/quota-dialog';
import { formatBytes, formatDateTime, formatNumber, formatRelative } from '@/lib/format';
import { quotaListQueryOptions, useDeleteQuota, type Quota } from '@/queries/quotas';

export const meta: Route.MetaFunction = () => [{ title: 'Quotas · Gatekeeper admin' }];

/** Each organisation's limits and what counts against them now, by `?namespace=`. Without a quota, it is unlimited. */
const QuotasRoute: FC = () => {
  const namespace = useFilter('namespace');
  const filterKey = useFilterKey();
  return (
    <Page>
      <PageHeader>
        <PageHeading>
          <PageTitle>Quotas</PageTitle>
          <PageDescription>
            Each organisation’s limits, against what counts towards them now: its live publisher and viewer sessions,
            and its data this month. An organisation without a quota is unlimited.
          </PageDescription>
        </PageHeading>
        <PageActions>
          <QuotaDialog>
            <PlusIcon />
            New quota
          </QuotaDialog>
        </PageActions>
      </PageHeader>
      <Filters>
        <FilterInput name="namespace" label="Namespace" placeholder="Any" />
      </Filters>
      <QueryBoundary key={filterKey}>
        <QuotaTable namespace={namespace} />
      </QueryBoundary>
    </Page>
  );
};

export default QuotasRoute;

interface QuotaTableProps {
  namespace: string | undefined;
}

const QuotaTable: FC<QuotaTableProps> = ({ namespace }) => {
  const quotasQuery = useSuspenseQuery(quotaListQueryOptions({ namespace }));
  const quotas = quotasQuery.data;
  if (quotas.length === 0) return <EmptyRow>No quotas: every organisation is unlimited.</EmptyRow>;
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Organisation</TableHead>
            <TableHead>Sessions</TableHead>
            <TableHead>Data this month</TableHead>
            <TableHead>Updated</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {quotas.map(quota => (
            // Keyed by its limits too, so its dialog starts from them again once they change.
            <QuotaRow
              key={`${quota.namespace}/${quota.organisation}/${quota.max_sessions}/${quota.max_monthly_bytes}`}
              quota={quota}
            />
          ))}
        </TableBody>
      </Table>
    </TableFrame>
  );
};

interface QuotaRowProps {
  quota: Quota;
}

const QuotaRow: FC<QuotaRowProps> = ({ quota }) => {
  return (
    <TableRow>
      <TableCell>
        <div className="flex flex-col gap-0.5">
          <span>{quota.organisation}</span>
          <Muted className="text-[0.6875rem]">{quota.namespace}</Muted>
        </div>
      </TableCell>
      <TableCell>
        <Usage used={quota.used.sessions} limit={quota.max_sessions}>
          {formatNumber(quota.used.sessions)} of{' '}
          {quota.max_sessions === null ? 'unlimited' : formatNumber(quota.max_sessions)}
        </Usage>
      </TableCell>
      <TableCell>
        <Usage used={quota.used.monthly_bytes} limit={quota.max_monthly_bytes}>
          {formatBytes(quota.used.monthly_bytes)} of{' '}
          {quota.max_monthly_bytes === null ? 'unlimited' : formatBytes(quota.max_monthly_bytes)}
        </Usage>
      </TableCell>
      <TableCell>
        <div className="flex flex-col gap-0.5">
          <span title={formatDateTime(quota.updated_at)}>{formatRelative(quota.updated_at)}</span>
          <Muted className="text-[0.6875rem]">by {quota.updated_by}</Muted>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex justify-end gap-1">
          <QuotaDialog quota={quota}>Edit</QuotaDialog>
          <DeleteQuota quota={quota} />
        </div>
      </TableCell>
    </TableRow>
  );
};

interface UsageProps {
  used: number;
  /** Null is unlimited: no bar. */
  limit: number | null;
  /** What is used of what, in words. */
  children: ReactNode;
}

/** How much of a limit is used: the words, over a bar that fills to it, amber from 80% and red once it is reached. */
const Usage: FC<UsageProps> = ({ used, limit, children }) => {
  const share = limit === null ? 0 : Math.min(1, limit === 0 ? 1 : used / limit);
  return (
    <div className="flex min-w-32 flex-col gap-1">
      <span className="tabular-nums">{children}</span>
      {limit !== null && (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div
            className={cn(
              'h-full rounded-full',
              share >= 1 ? 'bg-destructive' : share >= 0.8 ? 'bg-amber-500' : 'bg-emerald-500'
            )}
            style={{ width: `${share * 100}%` }}
          />
        </div>
      )}
    </div>
  );
};

interface DeleteQuotaProps {
  quota: Quota;
}

/** Removing an organisation's quota, once confirmed: it is unlimited from then on. */
const DeleteQuota: FC<DeleteQuotaProps> = ({ quota }) => {
  const remove = useDeleteQuota();
  const [open, setOpen] = useState(false);
  const tenant = { namespace: quota.namespace, organisation: quota.organisation };
  return (
    <Confirm open={open} onOpenChange={setOpen}>
      <ConfirmTrigger>Delete</ConfirmTrigger>
      <ConfirmContent
        title={`Remove ${quota.organisation}’s quota?`}
        description={`It is unlimited in ${quota.namespace} from then on.`}
        error={remove.error}
      >
        <ConfirmAction
          pending={remove.isPending}
          onConfirm={() => remove.mutate(tenant, { onSuccess: () => setOpen(false) })}
        >
          Remove
        </ConfirmAction>
      </ConfirmContent>
    </Confirm>
  );
};
