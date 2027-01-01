import { Suspense, type FC } from 'react';
import { useForm } from '@tanstack/react-form';
import { useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query';
import { HardDrivesIcon } from '@phosphor-icons/react';
import { Link, useNavigate } from 'react-router';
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
import { Badge } from '@conservationtv/ui/components/badge';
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

import type { Route } from './+types/agent';
import { AgentDuties } from '@/components/plan/agent-duties';
import { AgentLive } from '@/components/agents/agent-live';
import { AgentLogs, AgentLogsLines, AgentLogsLink, AgentLogsFilter } from '@/components/agents/agent-logs';
import { AgentSetup } from '@/components/agents/agent-setup';
import { PinButton } from '@/components/app/pins';
import { CopyButton } from '@conservationtv/ui/common/copy-button';
import { FormError } from '@/components/common/form-error';
import { PendingNote } from '@/components/common/pending-note';
import {
  BackLink,
  Fact,
  FactLabel,
  Facts,
  FactValue,
  Page,
  PageActions,
  PageDescription,
  PageHeader,
  PageHeading,
  PageTitle,
  Section,
  SectionDescription,
  SectionHeader,
  SectionHeading,
  SectionTitle
} from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { SubjectHealth } from '@/components/devices/subject-health';
import { deviceSubjectId } from '@/components/devices/subjects';
import { AgentSettingsSchema, type AgentSettingsInput } from '@/forms/schemas';
import { TextField } from '@/forms/text-field';
import { useDialog } from '@/hooks/use-dialog';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { useUnpinPage } from '@/hooks/use-unpin-page';
import { formatDate, formatRelative, shortPublicId } from '@/lib/format';
import { agentListQueryOptions, useDeleteAgent, useUpdateAgent } from '@/queries/agents';
import { deviceAddressListQueryOptions, useUpdateDevice } from '@/queries/devices';
import { networkListQueryOptions, useSetActiveAgent } from '@/queries/networks';
import { outputListQueryOptions } from '@/queries/outputs';
import { organisationStatusQueryOptions } from '@/queries/organisations';

export const meta: Route.MetaFunction = () => [{ title: 'Connector · conservation.tv studio' }];

/**
 * One agent: what the studio knows about it, and what it says about itself when asked directly. The studio's side (its
 * network, whether it is the active one, what it last reported) loads with the page; the live side is the agent's own
 * answer over iroh, in its own boundary, so a machine that is off doesn't hold the page up.
 */
const AgentRoute: FC<Route.ComponentProps> = ({ params }) => {
  return (
    <Page>
      <BackLink to=".." relative="path">
        Connectors
      </BackLink>
      <Suspense fallback={<PageLoading />}>
        <AgentView key={params.agentId} agentId={params.agentId} />
      </Suspense>
    </Page>
  );
};

interface AgentViewProps {
  agentId: string;
}

/** The agent, under the page's way back: what it is, what it says right now, and managing it; or that it is gone. */
const AgentView: FC<AgentViewProps> = ({ agentId }) => {
  const organisationId = useOrganisationId();
  const [agentsQuery, networksQuery, outputsQuery] = useSuspenseQueries({
    queries: [
      agentListQueryOptions(organisationId),
      networkListQueryOptions(organisationId),
      outputListQueryOptions(organisationId),
      // What the agent's health reads (SubjectHealth), loaded with the page.
      organisationStatusQueryOptions(organisationId)
    ]
  });
  const agent = agentsQuery.data.find(candidate => candidate.id === agentId);
  if (!agent?.device) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <HardDrivesIcon />
          </EmptyMedia>
          <EmptyTitle>Connector not found</EmptyTitle>
          <EmptyDescription>It may have been removed, or it belongs to another organisation.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  const network = networksQuery.data.find(candidate => candidate.id === agent.networkId);
  return (
    <>
      <AgentHeader
        agent={agent}
        name={agent.device.name}
        network={network}
        output={outputsQuery.data.find(output => output.device?.deviceId === agent.id)}
      />

      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Right now</SectionTitle>
            <SectionDescription>
              Asked of the connector itself, from this browser, over an encrypted peer-to-peer connection.
            </SectionDescription>
          </SectionHeading>
        </SectionHeader>
        <Suspense fallback={<PendingNote>Asking the connector…</PendingNote>}>
          <AgentLive publicId={agent.device.publicId} />
        </Suspense>
      </Section>

      <Section>
        <AgentLogs publicId={agent.device.publicId}>
          <SectionHeader>
            <SectionHeading>
              <SectionTitle>Logs</SectionTitle>
              <SectionDescription>
                What the connector writes as it runs, followed from this browser as it writes it. It keeps its last
                thousand lines.
              </SectionDescription>
            </SectionHeading>
          </SectionHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <AgentLogsLink />
            <AgentLogsFilter />
          </div>
          <AgentLogsLines />
        </AgentLogs>
      </Section>

      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>What it is doing</SectionTitle>
            <SectionDescription>
              The deliveries the plan gives it: those it holds at the gateway it runs, and those it sends on.
            </SectionDescription>
          </SectionHeading>
        </SectionHeader>
        <AgentDuties agentId={agentId} />
      </Section>
      <Section>
        <SectionHeader>
          <SectionTitle>About</SectionTitle>
        </SectionHeader>
        <Facts>
          <Fact>
            <FactLabel>Network</FactLabel>
            <FactValue>{network?.name ?? 'Unknown'}</FactValue>
          </Fact>
          <Fact>
            <FactLabel>Priority</FactLabel>
            <FactValue>{agent.priority}</FactValue>
          </Fact>
          <Fact>
            <FactLabel>Added</FactLabel>
            <FactValue>{formatDate(agent.device.createdAt)}</FactValue>
          </Fact>
          <Fact>
            <FactLabel>Public ID</FactLabel>
            <FactValue className="flex items-center gap-1 font-mono text-custom-12">
              <span title={agent.device.publicId}>{shortPublicId(agent.device.publicId)}</span>
              <CopyButton value={agent.device.publicId} label="Copy public ID" />
            </FactValue>
          </Fact>
          <Suspense>
            <ReportedAddress agentId={agent.id} />
          </Suspense>
        </Facts>
      </Section>

      <AgentManagement agent={agent} name={agent.device.name} />
    </>
  );
};

export default AgentRoute;

interface AgentManagementProps {
  agent: Agent;
  /** Its device's name. */
  name: string;
}

/**
 * Running the agent, for those who may read its key pair, and managing it, each part for those who may: renaming it
 * and changing its priority, making it its network's active one, and removing it. Nothing for anyone who may do none.
 */
const AgentManagement: FC<AgentManagementProps> = ({ agent, name }) => {
  const canProvision = usePermissionCheck('devices.provision');
  const canEdit = usePermissionCheck('devices.edit', 'agents.edit');
  // Which agent is active is the agents' own flag, which the network's operation sets.
  const canMakeActive = usePermissionCheck('agents.edit');
  const canRemove = usePermissionCheck('agents.remove', 'devices.remove');
  const activatable = canMakeActive && !agent.active;
  return (
    <>
      {canProvision && (
        <Section>
          <SectionHeader>
            <SectionHeading>
              <SectionTitle>Run it</SectionTitle>
              <SectionDescription>
                Start it on a machine at its site with this environment. One machine at a time: a second one started
                with the same key takes over from the first. The desktop app needs none of this: signing in there
                registers a connector of its own.
              </SectionDescription>
            </SectionHeading>
          </SectionHeader>
          <AgentSetup key={agent.id} agentId={agent.id} name={name} />
        </Section>
      )}

      {(canEdit || activatable || canRemove) && (
        <Section>
          <SectionHeader>
            <SectionTitle>Manage</SectionTitle>
          </SectionHeader>
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && <EditAgentDialog agent={agent} name={name} />}
            {activatable && <MakeActiveButton agent={agent} />}
            {canRemove && <DeleteAgentDialog agent={agent} name={name} />}
          </div>
        </Section>
      )}
    </>
  );
};

/** An output, as the agent's header names the one it runs. */
interface AgentOutput {
  id: string;
  name: string;
}

interface AgentHeaderProps {
  agent: Agent;
  name: string;
  network: Network | undefined;
  /** The output this agent runs OBS for, if any. */
  output: AgentOutput | undefined;
}

/** The agent's name with how it is doing and what it is for, and its pin. */
const AgentHeader: FC<AgentHeaderProps> = ({ agent, name, network, output }) => {
  const site = network?.name ?? 'its network';
  return (
    <>
      <PageHeader>
        <PageHeading>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <PageTitle>{name}</PageTitle>
            <SubjectHealth subjectId={deviceSubjectId(agent.id)} />
            {agent.active ? <Badge variant="secondary">Active</Badge> : <Badge variant="outline">Standby</Badge>}
            {output && (
              <Badge variant="outline" render={<Link to={`../../outputs/${output.id}`} relative="path" />}>
                Runs {output.name}
              </Badge>
            )}
          </div>
          <PageDescription>
            {agent.active ? `Delivering the streams of ${site}.` : `Standing by on ${site}.`}
          </PageDescription>
        </PageHeading>
        <PageActions>
          <PinButton label={name} kind="agent" />
        </PageActions>
      </PageHeader>
    </>
  );
};

interface AgentIdProps {
  agentId: string;
}

/** Where the agent last told the studio it can be reached on its own network; nothing if it has never said. */
const ReportedAddress: FC<AgentIdProps> = ({ agentId }) => {
  const organisationId = useOrganisationId();
  const addressesQuery = useSuspenseQuery(deviceAddressListQueryOptions(organisationId, agentId));
  const address = addressesQuery.data.find(candidate => candidate.preferred) ?? addressesQuery.data[0];
  if (!address) return null;
  return (
    <Fact>
      <FactLabel>Reported address</FactLabel>
      <FactValue title={`Reported ${formatRelative(address.reportedAt)}`}>{address.address}</FactValue>
    </Fact>
  );
};

interface AgentActionProps {
  agent: Agent;
}

/** Makes this agent its network's active one, in place of whichever is. */
const MakeActiveButton: FC<AgentActionProps> = ({ agent }) => {
  const organisationId = useOrganisationId();
  const setActive = useSetActiveAgent(organisationId);
  return (
    <>
      <Button
        variant="outline"
        loading={setActive.isPending}
        onClick={() => setActive.mutate({ networkId: agent.networkId, agentId: agent.id })}
      >
        Make active
      </Button>
      <FormError error={setActive.error} />
    </>
  );
};

interface EditAgentDialogProps extends AgentActionProps {
  name: string;
}

/**
 * Edits what may be changed of the agent: its name, which is its device's, and its priority, which is its own.
 * Only what changed is sent, the name first. An agent's network can't change: it is added to the one it runs on.
 */
const EditAgentDialog: FC<EditAgentDialogProps> = ({ agent, name }) => {
  const organisationId = useOrganisationId();
  const updateDevice = useUpdateDevice(organisationId);
  const updateAgent = useUpdateAgent(organisationId);
  const defaultValues: AgentSettingsInput = { name, priority: String(agent.priority) };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: AgentSettingsSchema },
    onSubmit: async ({ value }) => {
      const settings = AgentSettingsSchema.parse(value);
      if (settings.name !== name) await updateDevice.mutateAsync({ deviceId: agent.id, name: settings.name });
      if (settings.priority !== agent.priority) {
        await updateAgent.mutateAsync({ agentId: agent.id, priority: settings.priority });
      }
      dialog.close();
    }
  });
  // Two mutations save it: the dialog forgets the device's refusal itself, and the agent's when it opens.
  const dialog = useDialog(updateDevice, {
    onOpen: () => {
      updateAgent.reset();
      form.reset();
    }
  });
  return (
    <Dialog {...dialog.props}>
      <DialogTrigger render={<Button variant="outline" />}>Edit</DialogTrigger>
      <DialogContent>
        <form
          onSubmit={event => {
            event.preventDefault();
            // A refused save is shown from the mutation that refused it.
            form.handleSubmit().catch(() => undefined);
          }}
        >
          <DialogHeader>
            <DialogTitle>Edit {name}</DialogTitle>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">{field => <TextField field={field} label="Name" autoComplete="off" />}</form.Field>
            <form.Field name="priority">
              {field => (
                <TextField
                  field={field}
                  label="Priority"
                  description="Among a network’s connectors, the highest is preferred as the active one."
                  inputMode="numeric"
                  autoComplete="off"
                />
              )}
            </form.Field>
            <FormError error={updateDevice.error ?? updateAgent.error} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={updateDevice.isPending || updateAgent.isPending}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

interface DeleteAgentDialogProps extends AgentActionProps {
  name: string;
}

/** Removes the agent and its identity once confirmed, then goes back to the list. */
const DeleteAgentDialog: FC<DeleteAgentDialogProps> = ({ agent, name }) => {
  const organisationId = useOrganisationId();
  const navigate = useNavigate();
  const remove = useDeleteAgent(organisationId);
  const dialog = useDialog(remove);
  const unpin = useUnpinPage();
  return (
    <AlertDialog {...dialog.props}>
      <AlertDialogTrigger render={<Button variant="destructive" />}>Remove connector</AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its identity is deleted with it, so a machine still running it is refused from then on. It can’t be removed
            while a stream is published by it, or while it runs an output.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <FormError error={remove.error} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            loading={remove.isPending}
            onClick={() =>
              dialog.mutate(agent.id, {
                onSuccess: () => {
                  unpin();
                  navigate('..', { relative: 'path', replace: true });
                }
              })
            }
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
