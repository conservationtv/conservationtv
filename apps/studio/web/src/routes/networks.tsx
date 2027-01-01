import { Suspense, type ComponentProps, type FC } from 'react';
import { useForm } from '@tanstack/react-form';
import { useSuspenseQueries } from '@tanstack/react-query';
import { Link, Outlet } from 'react-router';
import { NetworkIcon, PlusIcon } from '@phosphor-icons/react';
import type { Agent, Network } from '@conservationtv/studio-sdk';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@conservationtv/ui/components/alert-dialog';
import { Button } from '@conservationtv/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@conservationtv/ui/components/dialog';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';
import { FieldGroup } from '@conservationtv/ui/components/field';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';
import { NativeSelect, NativeSelectOption } from '@conservationtv/ui/components/native-select';

import type { Route } from './+types/networks';
import { FormError } from '@/components/common/form-error';
import { PageActions, PageDescription, PageHeader, PageHeading, PageTitle } from '@/components/common/page';
import { Permitted } from '@/components/app/organisation';
import { PageLoading } from '@/components/common/page-loading';
import { NameSchema, type NameInput } from '@/forms/schemas';
import { TextField } from '@/forms/text-field';
import { useDialog } from '@/hooks/use-dialog';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { counted } from '@/lib/format';
import { agentListQueryOptions } from '@/queries/agents';
import { cameraListQueryOptions } from '@/queries/cameras';
import { gatewayListQueryOptions } from '@/queries/gateways';
import { networkListQueryOptions, useDeleteNetwork, useSetActiveAgent, useUpdateNetwork } from '@/queries/networks';
import type { RouteHandle } from '@/lib/page-prefetch';

export const meta: Route.MetaFunction = () => [{ title: 'Networks · conservation.tv studio' }];

/** What the page reads as it opens, started from a link to it before it is pressed (page-prefetch.ts). */
export const handle = {
  prefetch: ({ queryClient, params }) => {
    const { organisationId } = params;
    void queryClient.prefetchQuery(networkListQueryOptions(organisationId));
    void queryClient.prefetchQuery(agentListQueryOptions(organisationId));
    void queryClient.prefetchQuery(cameraListQueryOptions(organisationId));
    void queryClient.prefetchQuery(gatewayListQueryOptions(organisationId));
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

/**
 * An organisation's networks: the sites its cameras and agents are on. Each lists what is on it, and which of its
 * agents is active, the one delivering its streams. Everyone reads them; administrators add, rename and remove them and
 * choose the active agent.
 */
const NetworksRoute: FC = () => {
  return (
    <>
      <PageHeader>
        <PageHeading>
          <PageTitle>Networks</PageTitle>
          <PageDescription>
            The sites your cameras and connectors are on. One connector on each network is active: it pulls from the
            cameras there and delivers their streams.
          </PageDescription>
        </PageHeading>
        <Suspense fallback={null}>
          {/* A network comes with its gateway on site, made in the same write. */}
          <Permitted to={['networks.create', 'gateways.create']}>
            <PageActions>
              <Button nativeButton={false} render={<Link to="new" />}>
                <PlusIcon />
                Add network
              </Button>
            </PageActions>
          </Permitted>
        </Suspense>
      </PageHeader>
      <Suspense fallback={<PageLoading />}>
        <NetworkList />
      </Suspense>
      {/* A dialog routed over the page, such as adding one: `new`. */}
      <Outlet />
    </>
  );
};

/** The networks, each with its agents and what is on it; or that there are none yet. */
const NetworkList: FC = () => {
  const organisationId = useOrganisationId();
  const [networksQuery, agentsQuery, camerasQuery, gatewaysQuery] = useSuspenseQueries({
    queries: [
      networkListQueryOptions(organisationId),
      agentListQueryOptions(organisationId),
      cameraListQueryOptions(organisationId),
      gatewayListQueryOptions(organisationId)
    ]
  });
  const networks = networksQuery.data;
  return (
    <>
      {networks.length > 0 ? (
        <ItemGroup className="gap-2">
          {networks.map(network => (
            <NetworkRow
              key={network.id}
              network={network}
              agents={agentsQuery.data.filter(agent => agent.networkId === network.id)}
              cameraCount={camerasQuery.data.filter(camera => camera.device?.networkId === network.id).length}
              gatewayCount={gatewaysQuery.data.filter(gateway => gateway.networkId === network.id).length}
            />
          ))}
        </ItemGroup>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <NetworkIcon />
            </EmptyMedia>
            <EmptyTitle>No networks yet</EmptyTitle>
            <EmptyDescription>Add the site your cameras are on, then put a connector on it.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </>
  );
};

export default NetworksRoute;

interface NetworkRowProps {
  network: Network;
  /** The agents on this network. */
  agents: Agent[];
  cameraCount: number;
  gatewayCount: number;
}

/**
 * A network: what is on it, its active agent, and for those who may, renaming and removing it and choosing its active
 * agent, which is the agents' own flag.
 */
const NetworkRow: FC<NetworkRowProps> = ({ network, agents, cameraCount, gatewayCount }) => {
  const canEditNetworks = usePermissionCheck('networks.edit');
  const canRemoveNetworks = usePermissionCheck('networks.remove');
  const canChooseActiveAgent = usePermissionCheck('agents.edit');
  const active = agents.find(agent => agent.id === network.activeAgent?.id);
  return (
    <Item variant="outline">
      <ItemMedia variant="icon">
        <NetworkIcon />
      </ItemMedia>
      <ItemContent>
        <ItemTitle>{network.name}</ItemTitle>
        <ItemDescription>
          <CountLink to="../cameras">{counted(cameraCount, 'camera')}</CountLink> ·{' '}
          <CountLink to="../connectors">{counted(agents.length, 'connector')}</CountLink> ·{' '}
          <CountLink to="../gateways">{counted(gatewayCount, 'gateway')}</CountLink>
        </ItemDescription>
      </ItemContent>
      {(canEditNetworks || canRemoveNetworks) && (
        <ItemActions>
          {canEditNetworks && <RenameNetworkDialog network={network} />}
          {canRemoveNetworks && <DeleteNetworkDialog network={network} />}
        </ItemActions>
      )}
      <ItemFooter className="justify-start gap-3 border-t border-border pt-2.5">
        <span className="text-custom-12 text-custom-text-secondary">Active connector</span>
        {canChooseActiveAgent ? (
          <ActiveAgentSelect network={network} agents={agents} />
        ) : (
          <span className="text-custom-12 text-foreground">{active?.device?.name ?? 'None'}</span>
        )}
      </ItemFooter>
    </Item>
  );
};

/** One of a network's counts, opening the organisation's list of that kind of thing: the way to those lists. */
const CountLink: FC<ComponentProps<typeof Link>> = props => {
  return <Link className="underline-offset-2 hover:text-foreground hover:underline" {...props} />;
};

interface ActiveAgentSelectProps {
  network: Network;
  agents: Agent[];
}

/** Chooses the network's active agent from the agents on it, or none. Shows the choice being saved until it is. */
const ActiveAgentSelect: FC<ActiveAgentSelectProps> = ({ network, agents }) => {
  const organisationId = useOrganisationId();
  const setActive = useSetActiveAgent(organisationId);
  const stored = network.activeAgent?.id ?? '';
  const value = setActive.isPending ? (setActive.variables.agentId ?? '') : stored;
  return (
    <>
      <NativeSelect
        size="sm"
        aria-label={`Active connector on ${network.name}`}
        value={value}
        disabled={setActive.isPending || agents.length === 0}
        onChange={event => setActive.mutate({ networkId: network.id, agentId: event.target.value || null })}
      >
        <NativeSelectOption value="">None</NativeSelectOption>
        {agents.map(agent => (
          <NativeSelectOption key={agent.id} value={agent.id}>
            {agent.device?.name ?? 'Unnamed connector'}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <FormError error={setActive.error} />
    </>
  );
};

interface NetworkDialogProps {
  network: Network;
}

/** Renames the network; the form starts from its stored name each time the dialog opens. */
const RenameNetworkDialog: FC<NetworkDialogProps> = ({ network }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateNetwork(organisationId);
  const defaultValues: NameInput = { name: network.name };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: NameSchema },
    onSubmit: ({ value }) => dialog.mutate({ networkId: network.id, ...NameSchema.parse(value) })
  });
  const dialog = useDialog(update, { onOpen: () => form.reset() });
  return (
    <Dialog {...dialog.props}>
      <DialogTrigger render={<Button variant="ghost" size="sm" />}>Rename</DialogTrigger>
      <DialogContent>
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename {network.name}</DialogTitle>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">{field => <TextField field={field} label="Name" autoComplete="off" />}</form.Field>
            <FormError error={update.error} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={update.isPending}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

/** Removes the network once confirmed. The API refuses while anything is still on it, and says so here. */
const DeleteNetworkDialog: FC<NetworkDialogProps> = ({ network }) => {
  const organisationId = useOrganisationId();
  const remove = useDeleteNetwork(organisationId);
  const dialog = useDialog(remove);
  return (
    <AlertDialog {...dialog.props}>
      <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>Delete</AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {network.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            A network can only be deleted once its cameras, connectors and gateways have been moved or removed.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <FormError error={remove.error} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" loading={remove.isPending} onClick={() => dialog.mutate(network.id)}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
