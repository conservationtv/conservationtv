import { Suspense, useState, type FC } from 'react';
import { useForm } from '@tanstack/react-form';
import { useQueryClient, useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query';
import { ArrowRightIcon, MagnifyingGlassIcon, PlusIcon, VideoCameraIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';
import type { Camera, Stream } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';
import { FieldGroup, FieldSeparator } from '@conservationtv/ui/components/field';

import { AgentActivity, AgentActivityIcons } from '@/components/agents/agent-activity';
import { AxisHostField, CameraDriverField, RtspUrlField } from '@/components/cameras/camera-fields';
import { CameraDeck, CameraOperation } from '@/components/cameras/deck/camera-deck';
import { FoundCameras } from '@/components/cameras/found-cameras';
import { FormError } from '@/components/common/form-error';
import {
  ChoiceBox,
  ChoiceBoxes,
  ChoiceDescription,
  ChoiceTitle,
  ComingSoon,
  DownloadLinks,
  NeedHelp,
  StepActions,
  StepIntro,
  Waiting
} from '@/components/get-started/get-started-parts';
import { NewCameraSchema, type NewCameraInput } from '@/forms/schemas';
import { TextField } from '@/forms/text-field';
import { useOrganisationId } from '@/hooks/use-organisation';
import { SIMULATOR_DOWNLOADS, thisPlatform } from '@/lib/downloads';
import { refreshAgentConfiguration } from '@/queries/agent-readiness';
import { agentListQueryOptions } from '@/queries/agents';
import { cameraListQueryOptions, useCreateCamera } from '@/queries/cameras';
import { foundCameraKey, foundCameraName, type FoundCamera } from '@/queries/neighbours';
import { networkListQueryOptions } from '@/queries/networks';
import { streamListQueryOptions } from '@/queries/streams';

/** How often the camera's streams are read while its first has yet to appear. */
const STREAMS_MS = 3_000;

export interface CamerasStepProps {
  /** Goes on, once there is a camera. */
  onContinue: () => void;
}

/**
 * The second step: the livecams the stream is made of. Until there is one, the ways to add one: the camera simulator,
 * which the connector finds on its network as it would an Axis camera, an Axis camera it finds, or one entered by
 * hand. Once there is one, its picture and controls, with adding another and going on.
 */
export const CamerasStep: FC<CamerasStepProps> = ({ onContinue }) => {
  const organisationId = useOrganisationId();
  const { data: cameras } = useSuspenseQuery(cameraListQueryOptions(organisationId));
  const [adding, setAdding] = useState(false);
  // The newest is shown: the one just added.
  const latest = cameras.at(-1);
  if (!latest || adding) {
    return (
      <div className="flex flex-col gap-6">
        <AddFirstCamera onAdded={() => setAdding(false)} />
        {latest && (
          <StepActions>
            <Button variant="ghost" onClick={() => setAdding(false)}>
              Back to {latest.device?.name ?? 'your camera'}
            </Button>
          </StepActions>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      <StepIntro title="Set up cameras">
        <p>
          {cameras.length === 1
            ? 'Your first camera is in. Its picture shows here once the connector is pulling from it.'
            : `${cameras.length} cameras are in. The newest is below.`}
        </p>
      </StepIntro>
      <AddedCamera camera={latest} />
      <StepActions>
        <Button onClick={onContinue}>
          Continue
          <ArrowRightIcon />
        </Button>
        <Button variant="outline" onClick={() => setAdding(true)}>
          <PlusIcon />
          Add another camera
        </Button>
      </StepActions>
    </div>
  );
};

interface AddedCameraProps {
  camera: Camera;
}

/**
 * A camera just added: its picture and controls, as its own page has them, from the first stream it feeds. Its stream
 * is made with it, so it is waited for while the list is read again.
 */
const AddedCamera: FC<AddedCameraProps> = ({ camera }) => {
  const organisationId = useOrganisationId();
  const { data: streams } = useSuspenseQuery({
    ...streamListQueryOptions(organisationId),
    select: (all: Stream[]) => all.filter(stream => stream.sourceDeviceId === camera.id),
    refetchInterval: query =>
      query.state.data?.some(stream => stream.sourceDeviceId === camera.id) ? false : STREAMS_MS
  });
  const name = camera.device?.name ?? 'Unnamed camera';
  return (
    <div className="flex flex-col gap-4">
      <ConnectorActivity networkId={camera.device?.networkId ?? null} />
      <CameraOperation key={camera.id} cameraId={camera.id}>
        <CameraDeck camera={camera} name={name} stream={streams[0]} />
      </CameraOperation>
    </div>
  );
};

interface ConnectorActivityProps {
  /** The network the camera is on, whose active connector pulls from it. */
  networkId: string | null;
}

/**
 * What the connector pulling from the camera is doing about it, as it does it: the media server it downloads and
 * starts, and whether it reaches the camera. Nothing while the network has no active connector to ask.
 */
const ConnectorActivity: FC<ConnectorActivityProps> = ({ networkId }) => {
  const organisationId = useOrganisationId();
  const { data: agents } = useSuspenseQuery(agentListQueryOptions(organisationId));
  const agent = agents.find(candidate => candidate.active && candidate.networkId === networkId);
  if (!agent?.device) return null;
  return (
    <section className="flex items-center justify-between gap-4 rounded-xl border border-border bg-card px-4 py-2.5">
      <h3 className="text-custom-14 font-medium text-foreground">{agent.device.name}</h3>
      <AgentActivity publicId={agent.device.publicId}>
        <AgentActivityIcons />
      </AgentActivity>
    </section>
  );
};

interface AddFirstCameraProps {
  onAdded: () => void;
}

/**
 * The ways to add a camera: the simulator to download, then what the connector finds on its network (the simulator
 * among them), and a camera entered by hand. Picking a found camera fills the form in; adding it asks the connectors on
 * its network to fetch their configuration now, so they pull from it in moments.
 */
const AddFirstCamera: FC<AddFirstCameraProps> = ({ onAdded }) => {
  const platform = thisPlatform();
  const [picked, setPicked] = useState<FoundCamera>();
  return (
    <div className="flex flex-col gap-6">
      <StepIntro title="Set up cameras">
        <p>
          These are the livecams that will make up your stream. If you don’t have one installed right now, you can
          download our virtual camera simulator to keep trying it out. Or, you can set up a real camera.
        </p>
      </StepIntro>
      <ChoiceBoxes>
        <ChoiceBox primary>
          <ChoiceTitle>
            <VideoCameraIcon className="size-4" />
            The camera simulator
          </ChoiceTitle>
          <ChoiceDescription>
            Plays a recorded scene as a camera you can pan, tilt and zoom. Run it on the same network as your connector,
            and it appears under Found on your network below.
          </ChoiceDescription>
          <DownloadLinks downloads={SIMULATOR_DOWNLOADS} platform={platform} />
        </ChoiceBox>
        <ChoiceBox>
          <ChoiceTitle>
            <MagnifyingGlassIcon className="size-4" />
            Axis cameras
          </ChoiceTitle>
          <ChoiceDescription>
            Your connector looks for them on its network. Pick one below, or enter its address by hand.
          </ChoiceDescription>
        </ChoiceBox>
        <ChoiceBox>
          <ChoiceTitle>
            Hikvision cameras
            <ComingSoon />
          </ChoiceTitle>
          <ChoiceDescription>Until then, add one by its RTSP address below.</ChoiceDescription>
        </ChoiceBox>
      </ChoiceBoxes>
      <section className="flex flex-col gap-3">
        <h3 className="text-custom-14 font-medium text-foreground">Found on your network</h3>
        <Suspense fallback={<Waiting>Looking for cameras on your network…</Waiting>}>
          <FoundCameras onPick={setPicked} picked={picked && foundCameraKey(picked)} />
        </Suspense>
      </section>
      <section className="flex flex-col gap-3">
        <h3 className="text-custom-14 font-medium text-foreground">
          {picked ? `Add ${foundCameraName(picked)}` : 'Or connect one manually'}
        </h3>
        <ManualKinds />
        {/* Keyed by what was picked, so picking another starts its form afresh. */}
        <CameraForm key={picked ? foundCameraKey(picked) : 'manual'} picked={picked} onAdded={onAdded} />
      </section>
      <NeedHelp />
    </div>
  );
};

/** The other ways a camera comes in, beside an Axis camera's address and an RTSP URL, which the form takes. */
const ManualKinds: FC = () => {
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-custom-12 text-custom-text-secondary">
      <span>Sending from an encoder or OBS?</span>
      <Link to="../streams/new" className="text-foreground underline underline-offset-2 hover:no-underline">
        Publish to a stream over RTMP
      </Link>
      <span className="inline-flex items-center gap-1.5">
        NDI® <ComingSoon />
      </span>
    </p>
  );
};

/**
 * The resolutions an Axis camera is added with, which the form doesn't ask for: the simulator's. Until the agent asks
 * the camera for its own, a real Axis camera that streams others is corrected on its page.
 */
const SIMULATOR_RESOLUTIONS = '1280x720,480x270';

/**
 * A new camera's form as it starts: filled in from a camera the connector found (its name, network, address and RTSP
 * port, left empty for the default, 554), or empty on the organisation's first network.
 */
function cameraDefaults(picked: FoundCamera | undefined, firstNetworkId: string): NewCameraInput {
  const rtspPort = picked?.device.rtspPort;
  return {
    name: picked ? foundCameraName(picked) : '',
    networkId: picked?.networkId ?? firstNetworkId,
    driver: 'axis',
    host: picked ? new URL(picked.device.webUrl).origin : '',
    rtspPort: rtspPort === undefined || rtspPort === 554 ? '' : String(rtspPort),
    resolutions: SIMULATOR_RESOLUTIONS,
    url: '',
    username: '',
    password: '',
    state: 'enabled'
  };
}

interface CameraFormProps {
  /** A camera the connector found, which fills the form in. */
  picked: FoundCamera | undefined;
  onAdded: () => void;
}

/** What a camera needs to be added: its name, how it is reached, and its credentials if it asks for them. */
const CameraForm: FC<CameraFormProps> = ({ picked, onAdded }) => {
  const organisationId = useOrganisationId();
  const client = useQueryClient();
  const [{ data: networks }, { data: agents }] = useSuspenseQueries({
    queries: [networkListQueryOptions(organisationId), agentListQueryOptions(organisationId)]
  });
  const create = useCreateCamera(organisationId);
  const [refreshing, setRefreshing] = useState(false);
  const defaultValues = cameraDefaults(picked, networks[0]?.id ?? '');
  const form = useForm({
    defaultValues,
    validators: { onSubmit: NewCameraSchema },
    onSubmit: ({ value }) =>
      create.mutate(NewCameraSchema.parse(value), {
        onSuccess: async camera => {
          // Every connector on its network is asked, as which of them pulls from it is the plan's to say.
          const networkId = camera.device?.networkId ?? value.networkId;
          const asked = agents.flatMap(agent =>
            agent.networkId === networkId && agent.device ? [agent.device.publicId] : []
          );
          setRefreshing(true);
          await Promise.all(asked.map(publicId => refreshAgentConfiguration(organisationId, publicId)));
          setRefreshing(false);
          await client.invalidateQueries({ queryKey: ['streams', organisationId] });
          onAdded();
        }
      })
  });
  return (
    <form
      className="flex max-w-xl flex-col"
      onSubmit={event => {
        event.preventDefault();
        form.handleSubmit();
      }}
    >
      <FieldGroup>
        <form.Field name="name">
          {field => <TextField field={field} label="Name" placeholder="Hide camera" autoComplete="off" />}
        </form.Field>
        {!picked && <form.Field name="driver">{field => <CameraDriverField field={field} />}</form.Field>}
        <form.Subscribe selector={state => state.values.driver}>
          {driver =>
            driver === 'axis' ? (
              !picked && <form.Field name="host">{field => <AxisHostField field={field} />}</form.Field>
            ) : (
              <form.Field name="url">{field => <RtspUrlField field={field} />}</form.Field>
            )
          }
        </form.Subscribe>
        <FieldSeparator>Credentials, if it asks for them</FieldSeparator>
        <div className="grid grid-cols-2 gap-4">
          <form.Field name="username">
            {field => <TextField field={field} label="Username" autoComplete="off" spellCheck={false} />}
          </form.Field>
          <form.Field name="password">
            {field => <TextField field={field} label="Password" type="password" autoComplete="new-password" />}
          </form.Field>
        </div>
        <FormError error={create.error} />
        <div>
          <Button type="submit" loading={create.isPending || refreshing}>
            Add camera
          </Button>
        </div>
      </FieldGroup>
    </form>
  );
};
