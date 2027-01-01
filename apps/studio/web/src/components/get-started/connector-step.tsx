import { Suspense, useEffect, useState, type FC } from 'react';
import { useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query';
import { CheckCircleIcon, DesktopIcon, HardDrivesIcon } from '@phosphor-icons/react';
import type { Agent } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';
import { CopyButton } from '@conservationtv/ui/common/copy-button';

import { AgentSetup } from '@/components/agents/agent-setup';
import { FormError } from '@/components/common/form-error';
import {
  ChoiceBox,
  ChoiceBoxes,
  ChoiceDescription,
  ChoiceTitle,
  DownloadLinks,
  NeedHelp,
  StepIntro,
  Waiting
} from '@/components/get-started/get-started-parts';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { AGENT_DOWNLOADS, AGENT_IMAGE, thisPlatform } from '@/lib/downloads';
import { agentAnswersQueryOptions } from '@/queries/agent-readiness';
import { agentListQueryOptions, useCreateAgent } from '@/queries/agents';
import { networkListQueryOptions, useSetActiveAgent } from '@/queries/networks';

/** How often the agent list is read while waiting for a connector to register itself. */
const REGISTERED_MS = 3_000;
/** How long the connector that answered is shown before the next step. */
const CONNECTED_PAUSE_MS = 1_500;

export interface ConnectorStepProps {
  /** Goes on to cameras, once a connector answers. */
  onConnected: () => void;
}

/**
 * The first step: a computer that connects cameras to conservation.tv, an agent. Most people download the desktop app,
 * which registers itself as an agent once they sign in there; a server runs the agent's image with an agent made here.
 * Either way, the step waits for an agent that answers over iroh, then goes on by itself.
 */
export const ConnectorStep: FC<ConnectorStepProps> = ({ onConnected }) => {
  const platform = thisPlatform();
  return (
    <div className="flex flex-col gap-6">
      <StepIntro title="Set up a connector">
        <p>A connector is a computer that is used to connect cameras to conservation.tv.</p>
        <p>
          It can be your computer, a dedicated device or a server, on the same network as the cameras. Don’t know where
          to start? Download the desktop app.
        </p>
      </StepIntro>
      <ChoiceBoxes className="md:grid-cols-[2fr_1fr]">
        <ChoiceBox primary>
          <ChoiceTitle>
            <DesktopIcon className="size-4" />
            The desktop app
          </ChoiceTitle>
          <ChoiceDescription>
            Open it and sign in: it registers this computer as your organisation’s connector, and keeps it running in
            the background.
          </ChoiceDescription>
          <DownloadLinks downloads={AGENT_DOWNLOADS} platform={platform} />
        </ChoiceBox>
        <ServerChoice />
      </ChoiceBoxes>
      <ConnectorWaiting onConnected={onConnected} />
      <NeedHelp />
    </div>
  );
};

/**
 * What the step is waiting for, read again every few seconds: the agents registered, then whether each answers over
 * iroh. An agent that is off can take a while to give up on, so the answers suspend under their own boundary.
 */
const ConnectorWaiting: FC<ConnectorStepProps> = ({ onConnected }) => {
  const organisationId = useOrganisationId();
  const { data: agents } = useSuspenseQuery({
    ...agentListQueryOptions(organisationId),
    refetchInterval: REGISTERED_MS
  });
  const registered = agents.flatMap(agent => (agent.device ? [{ agent, publicId: agent.device.publicId }] : []));
  if (registered.length === 0) return <Waiting>Waiting for a connector to sign in…</Waiting>;
  const names = registered.map(({ agent }) => agent.device?.name ?? 'A connector').join(', ');
  return (
    <Suspense fallback={<Waiting>{names} registered. Waiting for it to come online…</Waiting>}>
      <ConnectorAnswers registered={registered} onConnected={onConnected} />
    </Suspense>
  );
};

/** An agent with a device, and its device's public ID, which it is dialled at. */
interface RegisteredAgent {
  agent: Agent;
  publicId: string;
}

interface ConnectorAnswersProps extends ConnectorStepProps {
  registered: RegisteredAgent[];
}

/**
 * Whether any of the registered agents answers: the first that does is shown as connected for a moment, then the next
 * step opens, without the person pressing anything. Only a network's active agent pulls its cameras, so one that
 * answers while standing by, as a second desktop app or a server set up and then not used leaves it, is made active
 * first, since the active one isn't answering.
 */
const ConnectorAnswers: FC<ConnectorAnswersProps> = ({ registered, onConnected }) => {
  const organisationId = useOrganisationId();
  const answers = useSuspenseQueries({
    queries: registered.map(({ publicId }) => agentAnswersQueryOptions(organisationId, publicId))
  });
  const answering = registered.filter((_, index) => answers[index]?.data.answered).map(({ agent }) => agent);
  const connected = answering.find(agent => agent.active);
  const standing = connected ? undefined : answering[0];
  const takeOver = useMadeActive(standing);
  const connectedId = connected?.id;
  useEffect(() => {
    if (!connectedId) return;
    const timer = setTimeout(onConnected, CONNECTED_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [connectedId, onConnected]);
  if (connected) {
    return (
      <p className="flex items-center gap-2 text-custom-13 text-foreground" role="status">
        <CheckCircleIcon weight="fill" className="size-4 text-emerald-600" />
        {connected.device?.name ?? 'Your connector'} is connected.
      </p>
    );
  }
  if (standing) {
    return (
      <div className="flex flex-col gap-2">
        <Waiting>{standing.device?.name ?? 'A connector'} answered. Making it your connector…</Waiting>
        <FormError error={takeOver.error} />
      </div>
    );
  }
  const names = registered.map(({ agent }) => agent.device?.name ?? 'A connector').join(', ');
  return <Waiting>{names} registered. Waiting for it to come online…</Waiting>;
};

/**
 * Makes `agent` its network's active agent, once for each agent given; none, nothing. Its `active` flag follows when
 * the agents are read again.
 */
function useMadeActive(agent: Agent | undefined) {
  const organisationId = useOrganisationId();
  const setActive = useSetActiveAgent(organisationId);
  const { mutate } = setActive;
  const agentId = agent?.id;
  const networkId = agent?.networkId;
  useEffect(() => {
    if (agentId && networkId) mutate({ networkId, agentId });
  }, [agentId, networkId, mutate]);
  return setActive;
}

/** The agent made for a server: its ID, and its name, which its environment names it by. */
interface MadeAgent {
  id: string;
  name: string;
}

/**
 * Running the agent on a server, with Docker: an agent is made here for it, whose environment, with its secret key,
 * starts the image as that agent. Administrators only, as its key is theirs to see.
 */
const ServerChoice: FC = () => {
  const organisationId = useOrganisationId();
  const canCreate = usePermissionCheck('agents.create', 'devices.create');
  const { data: networks } = useSuspenseQuery(networkListQueryOptions(organisationId));
  const create = useCreateAgent(organisationId);
  const [made, setMade] = useState<MadeAgent>();
  const network = networks[0];
  return (
    <ChoiceBox>
      <ChoiceTitle>
        <HardDrivesIcon className="size-4" />
        On a server
      </ChoiceTitle>
      <ChoiceDescription>
        Run the connector’s Docker image on a Linux server or a small computer, such as a Raspberry Pi, that stays on at
        the site.
      </ChoiceDescription>
      {/* Once made, its environment and how to start it; before, making it, for those who may. */}
      {made ? (
        <div className="flex flex-col gap-3">
          <ChoiceDescription>Save its environment as connector.env, then start it:</ChoiceDescription>
          <AgentSetup agentId={made.id} name={made.name} />
          <DockerCommand />
        </div>
      ) : (
        canCreate &&
        network && (
          <div className="flex flex-col items-start gap-2">
            <Button
              variant="outline"
              loading={create.isPending}
              onClick={() =>
                create.mutate(
                  { name: 'Server', networkId: network.id, priority: 0 },
                  { onSuccess: agent => setMade({ id: agent.id, name: agent.device?.name ?? 'Server' }) }
                )
              }
            >
              Set up a server
            </Button>
            <FormError error={create.error} />
          </div>
        )
      )}
    </ChoiceBox>
  );
};

/**
 * How the image is started: on the host's network, which finding cameras needs (they answer by multicast), and
 * restarted with the machine.
 */
const DockerCommand: FC = () => {
  const command = [
    'docker run -d --name conservationtv-connector \\',
    '  --network host --restart unless-stopped \\',
    '  --env-file connector.env \\',
    `  ${AGENT_IMAGE}`
  ].join('\n');
  return (
    <div className="relative rounded-md border border-border bg-muted/40">
      <pre className="overflow-x-auto p-3 pr-10 font-mono text-custom-12 leading-relaxed text-foreground">
        {command}
      </pre>
      <div className="absolute top-2 right-2">
        <CopyButton value={command} label="Copy the command" />
      </div>
    </div>
  );
};
