import { useState, type FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { PlusIcon } from '@phosphor-icons/react';
import { Button } from '@conservationtv/ui/components/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@conservationtv/ui/components/table';

import type { Route } from './+types/consumers';
import { MutationError } from '@/components/api-error';
import { Confirm, ConfirmAction, ConfirmContent, ConfirmTrigger } from '@/components/confirm';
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
import { Status } from '@/components/status';
import { TokenDialog } from '@/components/token-dialog';
import { formatDateTime, formatRelative } from '@/lib/format';
import { consumerListQueryOptions, useDeleteConsumer, useUpdateConsumer, type Consumer } from '@/queries/consumers';

export const meta: Route.MetaFunction = () => [{ title: 'Consumers · Gatekeeper admin' }];

/**
 * The environment's consumers: the deployments (a studio stack, a preview) that exchange their token for grants, each
 * in its own namespace. Suspending one refuses its token; credentials it already holds last until they expire.
 */
const ConsumersRoute: FC = () => {
  return (
    <Page>
      <PageHeader>
        <PageHeading>
          <PageTitle>Consumers</PageTitle>
          <PageDescription>
            Who may exchange a token for grants, each in its own namespace. Suspending a consumer refuses its token;
            credentials it already holds last until they expire, so revoke its grants to end them sooner.
          </PageDescription>
        </PageHeading>
        <PageActions>
          <TokenDialog>
            <PlusIcon />
            New consumer
          </TokenDialog>
        </PageActions>
      </PageHeader>
      <QueryBoundary>
        <ConsumerTable />
      </QueryBoundary>
    </Page>
  );
};

export default ConsumersRoute;

const ConsumerTable: FC = () => {
  const consumersQuery = useSuspenseQuery(consumerListQueryOptions());
  const consumers = consumersQuery.data;
  if (consumers.length === 0) return <EmptyRow>No consumers yet.</EmptyRow>;
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Namespace</TableHead>
            <TableHead>State</TableHead>
            <TableHead>Created</TableHead>
            <TableHead>Updated</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {consumers.map(consumer => (
            <ConsumerRow key={consumer.namespace} consumer={consumer} />
          ))}
        </TableBody>
      </Table>
    </TableFrame>
  );
};

interface ConsumerRowProps {
  consumer: Consumer;
}

const ConsumerRow: FC<ConsumerRowProps> = ({ consumer }) => {
  const update = useUpdateConsumer();
  const suspended = consumer.suspended_at !== null;
  return (
    <TableRow>
      <TableCell>
        <Code>{consumer.namespace}</Code>
      </TableCell>
      <TableCell>
        {consumer.suspended_at === null ? (
          <Status tone="ok">Active</Status>
        ) : (
          <Status tone="warning" title={formatDateTime(consumer.suspended_at)}>
            Suspended {formatRelative(consumer.suspended_at)}
          </Status>
        )}
      </TableCell>
      <TableCell title={formatDateTime(consumer.created_at)}>{formatRelative(consumer.created_at)}</TableCell>
      <TableCell>
        <div className="flex flex-col gap-0.5">
          <span title={formatDateTime(consumer.updated_at)}>{formatRelative(consumer.updated_at)}</span>
          <Muted className="text-[0.6875rem]">by {consumer.updated_by}</Muted>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex flex-col items-end gap-1">
          <div className="flex justify-end gap-1">
            <Button
              variant="ghost"
              size="sm"
              loading={update.isPending}
              onClick={() => update.mutate({ namespace: consumer.namespace, suspended: !suspended })}
            >
              {suspended ? 'Resume' : 'Suspend'}
            </Button>
            <TokenDialog namespace={consumer.namespace}>Replace token</TokenDialog>
            <DeleteConsumer namespace={consumer.namespace} />
          </div>
          <MutationError error={update.error} />
        </div>
      </TableCell>
    </TableRow>
  );
};

interface DeleteConsumerProps {
  namespace: string;
}

/** Removing a consumer, once confirmed: its token stops working; its grants, sessions, usage and quotas are kept. */
const DeleteConsumer: FC<DeleteConsumerProps> = ({ namespace }) => {
  const remove = useDeleteConsumer();
  const [open, setOpen] = useState(false);
  return (
    <Confirm open={open} onOpenChange={setOpen}>
      <ConfirmTrigger>Delete</ConfirmTrigger>
      <ConfirmContent
        title={`Delete ${namespace}?`}
        description="Its token stops working at once. Its grants, sessions, usage and quotas are kept; credentials it already holds last until they expire."
        error={remove.error}
      >
        <ConfirmAction
          pending={remove.isPending}
          onConfirm={() => remove.mutate(namespace, { onSuccess: () => setOpen(false) })}
        >
          Delete
        </ConfirmAction>
      </ConfirmContent>
    </Confirm>
  );
};
