import { Suspense, type FC } from 'react';
import { useQueryClient, useSuspenseQueries } from '@tanstack/react-query';
import { ArrowClockwiseIcon, VideoCameraIcon } from '@phosphor-icons/react';
import type { Camera, Network } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { cn } from '@conservationtv/ui/lib/utils';

import { useOrganisationId } from '@/hooks/use-organisation';
import { agentListQueryOptions } from '@/queries/agents';
import { cameraListQueryOptions } from '@/queries/cameras';
import { agentNeighboursQueryOptions, foundCameraKey, isRegistered, type FoundCamera } from '@/queries/neighbours';
import { networkListQueryOptions } from '@/queries/networks';

// The cameras the organisation's agents find on their networks that it hasn't added yet, offered when a camera is
// added: picking one fills in what the agent heard of it. Every agent is asked directly, over iroh; one that is off is
// left out once it hasn't answered.

export interface FoundCamerasProps {
  /** Called with the camera picked. */
  onPick: (camera: FoundCamera) => void;
  /** The camera picked, by its `foundCameraKey`, to show it as picked. */
  picked?: string;
}

/** The cameras the organisation's agents find, while they are asked; nothing when it has no agents. */
export const FoundCameras: FC<FoundCamerasProps> = props => {
  const organisationId = useOrganisationId();
  const [agentsQuery, camerasQuery, networksQuery] = useSuspenseQueries({
    queries: [
      agentListQueryOptions(organisationId),
      cameraListQueryOptions(organisationId),
      networkListQueryOptions(organisationId)
    ]
  });
  const agentList = agentsQuery.data;
  const agents = agentList.flatMap(agent =>
    agent.device ? [{ networkId: agent.networkId, publicId: agent.device.publicId }] : []
  );
  if (agents.length === 0) return null;
  return (
    <Suspense
      fallback={
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          Looking for cameras on your networks…
        </p>
      }
    >
      <FoundCameraList agents={agents} cameras={camerasQuery.data} networks={networksQuery.data} {...props} />
    </Suspense>
  );
};

/** An agent to ask: its network, and its device's public ID, its iroh endpoint ID. */
interface AskedAgent {
  networkId: string;
  publicId: string;
}

interface FoundCameraListProps extends FoundCamerasProps {
  agents: AskedAgent[];
  /** The organisation's cameras, which aren't offered again. */
  cameras: Camera[];
  networks: Network[];
}

/** Every agent's answer, merged by `foundCameraKey`, without the cameras already added. */
const FoundCameraList: FC<FoundCameraListProps> = ({ agents, cameras: registered, networks, onPick, picked }) => {
  const organisationId = useOrganisationId();
  const client = useQueryClient();
  const answers = useSuspenseQueries({
    queries: agents.map(agent => agentNeighboursQueryOptions(organisationId, agent.publicId))
  });
  const found = new Map<string, FoundCamera>();
  agents.forEach((agent, index) => {
    // Two agents on one network hear the same cameras: each is listed once, as the first agent to answer heard it,
    // unless it is added already. An agent that couldn't be asked adds nothing, and is counted below to say so.
    const answer = answers[index]?.data;
    if (!answer || 'failure' in answer) return;
    for (const device of answer.neighbours) {
      const camera = { device, networkId: agent.networkId };
      const key = foundCameraKey(camera);
      if (found.has(key) || isRegistered(device, agent.networkId, registered)) continue;
      found.set(key, camera);
    }
  });
  const unanswered = answers.filter(answer => 'failure' in answer.data).length;
  const looking = answers.some(answer => answer.isFetching);
  const lookAgain = () =>
    Promise.all(
      agents.map(agent => {
        const { queryKey } = agentNeighboursQueryOptions(organisationId, agent.publicId);
        return client.refetchQueries({ queryKey });
      })
    );
  const cameras = [...found.values()];
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {cameras.length > 0
            ? 'Found on your networks. Pick one to fill in its details.'
            : 'No cameras found on your networks that aren’t added already.'}
          {unanswered > 0 && ` ${unanswered === 1 ? 'A connector' : `${unanswered} connectors`} didn’t answer.`}
        </p>
        <Button type="button" variant="ghost" size="sm" onClick={() => void lookAgain()} disabled={looking}>
          {looking ? <Spinner /> : <ArrowClockwiseIcon />}
          Look again
        </Button>
      </div>
      {cameras.length > 0 && (
        <ItemGroup className="gap-1.5">
          {cameras.map(camera => (
            <FoundCameraItem
              key={foundCameraKey(camera)}
              camera={camera}
              networks={networks}
              picked={picked === foundCameraKey(camera)}
              onPick={onPick}
            />
          ))}
        </ItemGroup>
      )}
    </div>
  );
};

interface FoundCameraItemProps {
  camera: FoundCamera;
  networks: Network[];
  picked: boolean;
  onPick: (camera: FoundCamera) => void;
}

/**
 * A found camera, by the name it gives itself, or its model or address when it gives none; then its model, when that
 * isn't its name, where its web server is, and its network when the organisation has more than one.
 */
const FoundCameraItem: FC<FoundCameraItemProps> = ({ camera, networks, picked, onPick }) => {
  const { device } = camera;
  const network = networks.length > 1 ? networks.find(candidate => candidate.id === camera.networkId) : undefined;
  const { host } = new URL(device.webUrl);
  const details = [device.model !== device.name ? device.model : undefined, host, network?.name].filter(
    detail => detail !== undefined
  );
  return (
    <Item
      variant="outline"
      size="sm"
      className={cn('cursor-pointer text-left hover:bg-muted', picked && 'border-primary bg-muted')}
      render={<button type="button" aria-pressed={picked} onClick={() => onPick(camera)} />}
    >
      <ItemMedia variant="icon">
        <VideoCameraIcon />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="truncate">{device.name ?? device.model ?? device.address}</ItemTitle>
        <ItemDescription className="truncate">{details.join(' · ')}</ItemDescription>
      </ItemContent>
    </Item>
  );
};
