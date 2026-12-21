import { Suspense, useState, type FC, type ReactNode } from 'react';
import { useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query';
import { CheckIcon, DesktopIcon } from '@phosphor-icons/react';
import type { Agent } from '@conservationtv/studio-sdk';
import type { OutputListV2Output } from '@conservationtv/studio-sdk/versions';
import { Button } from '@conservationtv/ui/components/button';
import { Field, FieldContent, FieldDescription, FieldLabel, FieldTitle } from '@conservationtv/ui/components/field';
import { NativeSelect, NativeSelectOption } from '@conservationtv/ui/components/native-select';
import { RadioGroup, RadioGroupItem } from '@conservationtv/ui/components/radio-group';

import { AgentActivity, AgentActivityList, AgentActivityStreaming } from '@/components/agents/agent-activity';
import { FormError } from '@/components/common/form-error';
import { OutputPreviewPlayer } from '@/components/outputs/output-preview-player';
import { SubjectHealth } from '@/components/devices/subject-health';
import { programSubjectId } from '@/components/devices/subjects';
import { DownloadLinks, NeedHelp, StepActions, StepIntro, Waiting } from '@/components/get-started/get-started-parts';
import { useOrganisationId } from '@/hooks/use-organisation';
import { AGENT_DOWNLOADS, thisPlatform } from '@/lib/downloads';
import { refreshAgentConfiguration } from '@/queries/agent-readiness';
import { agentListQueryOptions } from '@/queries/agents';
import { channelListQueryOptions } from '@/queries/channels';
import {
  outputListQueryOptions,
  useCreateForward,
  useCreateOutput,
  useCreatePreview,
  useSetOutputDevice,
  useUpdateOutput
} from '@/queries/outputs';
import { showListQueryOptions, useCreateShow } from '@/queries/shows';

/** How often the agents are read while one is awaited to publish from. */
const REGISTERED_MS = 3_000;

/** An output as the list reads it: with its device and forwards. */
type ListedOutput = OutputListV2Output['outputs'][number];

/** Which connector publishes: the one the cameras are on, or another. */
type Publisher = 'same' | 'another';

/** Publishing, once started: the output, the show it follows, and the connector running it. */
interface Started {
  outputId: string;
  showId: string;
  /** The output's preview at conservation.tv, which the page plays once it goes out. */
  previewId: string;
  agent: Agent;
}

export interface PublishingStepProps {
  /** Finishes getting started, once the person has seen it publish, or chooses not to wait. */
  onFinish: (showId: string | undefined) => void;
}

/**
 * The last step: which connector sends the show out, drawn by vignette's native renderer (experimental), to every
 * channel connected. The connector the cameras are on is the default; another is for a site whose upload can't carry
 * the stream, or a computer that can't spare the work. Starting sets the output up, then shows what the connector does
 * about it, asked of it over iroh: the renderer downloading, then the programme going out.
 */
export const PublishingStep: FC<PublishingStepProps> = ({ onFinish }) => {
  const [started, setStarted] = useState<Started>();
  return (
    <div className="flex flex-col gap-6">
      <StepIntro title="Publishing">
        <p>
          Publishing draws the show and sends it to your channels. It is drawn by our new renderer, which is still
          experimental.
        </p>
      </StepIntro>
      {started ? (
        <>
          <PublishingProgress outputId={started.outputId} previewId={started.previewId} agent={started.agent} />
          <NeedHelp />
          <StepActions>
            <Button onClick={() => onFinish(started.showId)}>
              <CheckIcon />
              Finish
            </Button>
          </StepActions>
        </>
      ) : (
        <PublishingChoice onStarted={setStarted} />
      )}
    </div>
  );
};

interface PublishingChoiceProps {
  onStarted: (started: Started) => void;
}

/** Choosing the connector that publishes, where it goes out to, and starting. */
const PublishingChoice: FC<PublishingChoiceProps> = ({ onStarted }) => {
  const organisationId = useOrganisationId();
  const [{ data: agents }, { data: outputs }, { data: shows }, { data: channelList }] = useSuspenseQueries({
    queries: [
      { ...agentListQueryOptions(organisationId), refetchInterval: REGISTERED_MS },
      outputListQueryOptions(organisationId),
      showListQueryOptions(organisationId),
      channelListQueryOptions(organisationId)
    ]
  });
  const { cameraConnector, others } = connectorsOf(agents);
  const output = outputs.find(candidate => candidate.control === 'show' && candidate.showId) ?? outputs[0];
  const [publisher, setPublisher] = useState<Publisher>('same');
  const [otherId, setOtherId] = useState<string>();
  const other = others.find(agent => agent.id === otherId) ?? others[0];
  const chosen = publisher === 'same' ? cameraConnector : other;
  const start = useStartPublishing();
  const channels = channelList.channels.map(channel => channel.name);
  /** Sets publishing up from `agent`, then shows how it goes. */
  const begin = async (agent: Agent) => {
    const result = await start.run({ agent, output, showId: output?.showId ?? shows[0]?.id });
    if (result) onStarted({ ...result, agent });
  };
  return (
    <>
      <RadioGroup value={publisher} onValueChange={value => setPublisher(value === 'another' ? 'another' : 'same')}>
        <PublisherOption value="same" title="Use the same connector for publishing">
          {cameraConnector?.device?.name ?? 'Your connector'} draws the show and sends it out, as well as connecting the
          cameras. Best when the site’s internet can upload the stream, about 6 Mbps.
        </PublisherOption>
        <PublisherOption value="another" title="Use another device or another network">
          A computer elsewhere, with a faster connection, draws the show from the cameras’ streams and sends it out.
          Best when the site’s upload is slow or shared, or its connector is busy enough already.
        </PublisherOption>
      </RadioGroup>
      {publisher === 'another' && <AnotherConnector others={others} chosenId={other?.id} onChoose={setOtherId} />}
      <p className="text-custom-12 text-custom-text-secondary">
        {whereItGoes(channels)} This can be changed later, from the output’s page.
      </p>
      <FormError error={start.error} />
      <NeedHelp />
      <StepActions>
        <Button disabled={!chosen} loading={start.isPending} onClick={() => chosen && void begin(chosen)}>
          Start publishing
        </Button>
      </StepActions>
    </>
  );
};

/** The connectors: the cameras' (the network's active agent, or the first there is), and the others. */
function connectorsOf(agents: Agent[]) {
  const connectors = agents.filter(agent => agent.device);
  const cameraConnector = connectors.find(agent => agent.active) ?? connectors[0];
  const others = connectors.filter(agent => agent.id !== cameraConnector?.id);
  return { cameraConnector, others };
}

/** Where the show goes out to, by its channels' names. */
function whereItGoes(channels: string[]): string {
  if (channels.length === 0) return 'No channels are connected yet, so it goes out nowhere until you connect one.';
  return `It goes out to ${channels.join(', ')}.`;
}

interface PublisherOptionProps {
  value: Publisher;
  title: string;
  /** Why someone would choose it. */
  children: ReactNode;
}

/** One way to publish, as a card with its radio. */
const PublisherOption: FC<PublisherOptionProps> = ({ value, title, children }) => {
  return (
    <FieldLabel htmlFor={`publisher-${value}`}>
      <Field orientation="horizontal">
        <FieldContent>
          <FieldTitle>{title}</FieldTitle>
          <FieldDescription>{children}</FieldDescription>
        </FieldContent>
        <RadioGroupItem id={`publisher-${value}`} value={value} />
      </Field>
    </FieldLabel>
  );
};

interface AnotherConnectorProps {
  /** The connectors other than the cameras'. */
  others: Agent[];
  chosenId: string | undefined;
  onChoose: (agentId: string) => void;
}

/** Choosing the other connector: one of the others, or, with none yet, how to set one up; it is listed once it is. */
const AnotherConnector: FC<AnotherConnectorProps> = ({ others, chosenId, onChoose }) => {
  if (others.length === 0) {
    return (
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
        <p className="flex items-center gap-2 text-custom-13 font-medium text-foreground">
          <DesktopIcon className="size-4" />
          Set up the other computer
        </p>
        <p className="text-custom-12 text-custom-text-secondary">
          Download the desktop app there and sign in: it is listed here once it has.
        </p>
        <DownloadLinks downloads={AGENT_DOWNLOADS} platform={thisPlatform()} />
        <Waiting>Waiting for another connector…</Waiting>
      </div>
    );
  }
  return (
    <NativeSelect value={chosenId ?? ''} onChange={event => onChoose(event.target.value)} aria-label="Connector">
      {others.map(agent => (
        <NativeSelectOption key={agent.id} value={agent.id}>
          {agent.device?.name ?? 'Unnamed connector'}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
};

interface StartPublishing {
  /** The connector to publish from. */
  agent: Agent;
  /** The output to publish with, when there is one. */
  output: ListedOutput | undefined;
  /** The show it is to follow, when it has none, or there is no output. */
  showId: string | undefined;
}

/** Where publishing was set up: the output, the show it follows, and its preview at conservation.tv. */
interface PublishingSetUp {
  outputId: string;
  showId: string;
  previewId: string;
}

/** The built-in gateway the programme is previewed at, so the page can play it. */
const PREVIEW_GATEWAY = 'conservationtv';

/**
 * Setting the output up to publish: the show and an output following it, made if they are gone; drawn by the native
 * renderer; run by the connector chosen; previewed at conservation.tv; and sent to every channel. Then the connector is
 * asked to fetch its configuration now. A channel another output already sends to is left to it.
 */
function useStartPublishing() {
  const organisationId = useOrganisationId();
  const { data: channelList } = useSuspenseQuery(channelListQueryOptions(organisationId));
  const createShow = useCreateShow(organisationId);
  const createOutput = useCreateOutput(organisationId);
  const updateOutput = useUpdateOutput(organisationId);
  const setDevice = useSetOutputDevice(organisationId);
  const createForward = useCreateForward(organisationId);
  const createPreview = useCreatePreview(organisationId);
  const [error, setError] = useState<Error | null>(null);
  const [isPending, setPending] = useState(false);

  /** The output to publish with, following the show, drawn natively: made, or changed to, as it needs. */
  const ensureOutput = async (output: ListedOutput | undefined, showId: string | undefined) => {
    const followed = showId ?? (await createShow.mutateAsync({ name: 'Main' })).id;
    if (!output) {
      const made = await createOutput.mutateAsync({
        name: 'Main',
        control: 'show',
        showId: followed,
        renderer: 'native'
      });
      // A new output has no agent and sends to no channel yet.
      return { output: { ...made, device: null, forwards: [], previews: [] }, followed };
    }
    const ready = output.control === 'show' && output.showId === followed && output.renderer === 'native';
    if (!ready) {
      await updateOutput.mutateAsync({ outputId: output.id, control: 'show', showId: followed, renderer: 'native' });
    }
    return { output, followed };
  };

  /** Sends the output to every channel it doesn't yet, each on its own: one another output sends to is refused. */
  const forwardEverywhere = async (output: Pick<ListedOutput, 'id' | 'forwards'>) => {
    const forwarded = new Set(output.forwards.map(forward => forward.channelId));
    const unforwarded = channelList.channels.filter(channel => !forwarded.has(channel.id));
    await Promise.allSettled(
      unforwarded.map(channel => createForward.mutateAsync({ outputId: output.id, channelId: channel.id }))
    );
  };

  /** The output's preview at conservation.tv: the one it has, or made. */
  const ensurePreview = async (output: Pick<ListedOutput, 'id' | 'previews'>) => {
    const existing = output.previews.find(preview => preview.gatewayId === PREVIEW_GATEWAY);
    if (existing) return existing.id;
    const made = await createPreview.mutateAsync({ outputId: output.id, gatewayId: PREVIEW_GATEWAY });
    return made.id;
  };

  /** Sets it all up from `agent`, keeping the first failure to show; none on success. */
  const run = async ({ agent, output, showId }: StartPublishing): Promise<PublishingSetUp | undefined> => {
    setError(null);
    setPending(true);
    try {
      const { output: publishing, followed } = await ensureOutput(output, showId);
      if (publishing.device?.deviceId !== agent.id) {
        await setDevice.mutateAsync({ outputId: publishing.id, deviceId: agent.id });
      }
      const previewId = await ensurePreview(publishing);
      await forwardEverywhere(publishing);
      // Not waited for: best effort, and an agent that is off would hold the button until it is given up on.
      if (agent.device) void refreshAgentConfiguration(organisationId, agent.device.publicId);
      return { outputId: publishing.id, showId: followed, previewId };
    } catch (failure) {
      setError(failure instanceof Error ? failure : new Error(String(failure)));
      return undefined;
    } finally {
      setPending(false);
    }
  };
  return { run, error, isPending };
}

interface PublishingProgressProps {
  outputId: string;
  /** Its preview at conservation.tv, played once it goes out. */
  previewId: string;
  /** The connector publishing it. */
  agent: Agent;
}

/**
 * What the connector is doing about publishing, as it does it: the renderer it downloads the first time round, the
 * output and show coming up, and the stream starting, as it says over iroh, with the programme playing once it goes
 * out; then how the programme is doing, as the organisation's status judges it.
 */
const PublishingProgress: FC<PublishingProgressProps> = ({ outputId, previewId, agent }) => {
  return (
    <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4">
      <h3 className="text-custom-14 font-medium text-foreground">{agent.device?.name ?? 'Your connector'}</h3>
      {agent.device ? (
        <AgentActivity publicId={agent.device.publicId}>
          <AgentActivityStreaming>
            <OutputPreviewPlayer outputId={outputId} previewId={previewId} />
          </AgentActivityStreaming>
          <AgentActivityList />
        </AgentActivity>
      ) : (
        <Waiting>Setting the show up…</Waiting>
      )}
      <div className="flex items-center gap-2 text-custom-13 text-custom-text-secondary">
        <span>The programme:</span>
        <Suspense fallback={null}>
          <SubjectHealth subjectId={programSubjectId(outputId)} />
        </Suspense>
      </div>
      <p className="text-custom-12 text-custom-text-secondary">You can finish now: it carries on without this page.</p>
    </div>
  );
};
