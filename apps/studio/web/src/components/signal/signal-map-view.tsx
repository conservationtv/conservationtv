import type { FC, ReactNode } from 'react';
import { ArrowSquareInIcon, EyeIcon, FolderSimpleIcon, NetworkIcon, NetworkXIcon } from '@phosphor-icons/react';
import { cn } from '@conservationtv/ui/lib/utils';

import { useSignalBroadcastLayer } from '@/components/signal/signal-broadcast-layer';
import { useSignalGroup, useSignalTopology } from '@/components/signal/signal-context';
import {
  SignalGroup,
  SignalGroupCaret,
  SignalGroupContent,
  SignalGroupMember,
  SignalGroupMembers,
  SignalGroupNote,
  SignalGroupShut,
  SignalGroupShutContent,
  SignalGroupTrigger
} from '@/components/signal/signal-group';
import { GatewayIcon, PlatformIcon, SourceIcon } from '@/components/signal/signal-icons';
import { SignalLinks } from '@/components/signal/signal-links';
import {
  SignalColumn,
  SignalColumnContent,
  SignalColumnCount,
  SignalColumnHeader,
  SignalColumnItem,
  SignalJoin,
  SignalLane,
  SignalLaneHeader,
  SignalMap,
  SignalRail,
  SignalRailHead,
  SignalRails
} from '@/components/signal/signal-map';
import {
  SignalAspect,
  SignalBars,
  SignalDots,
  SignalHealth,
  SignalNode,
  SignalNodeBody,
  SignalNodeFlag,
  SignalNodeIcon,
  SignalNodeMeta,
  SignalNodeTitle
} from '@/components/signal/signal-node';
import { SignalPlace } from '@/components/signal/signal-place';
import { Appear, Reveal, Swap } from '@/components/signal/signal-presence';
import { PRESSABLE, pressable } from '@/components/signal/signal-press';
import type { SignalBroadcast, SignalChannel, SignalGateway, SignalNetwork } from '@/components/signal/signal-system';
import { useSignalThing } from '@/components/signal/signal-things';
import {
  broadcastTroubled,
  broadcastTrouble,
  channelTroubled,
  channelTrouble,
  groupTroubled,
  joinId,
  sourceTrouble,
  type GroupView,
  type SourceView,
  type SubgroupView
} from '@/components/signal/signal-topology';

const COLUMN = 'min-w-46 max-w-96 flex-1 basis-0';

interface ChannelProps {
  channel: SignalChannel;
}

const ChannelNote: FC<ChannelProps> = ({ channel }) => {
  const trouble = channelTrouble(channel);
  if (trouble === null && channel.viewers === undefined) return null;
  return (
    <Swap id={trouble ? channel.status : 'watching'}>
      {trouble ? (
        <SignalNodeMeta tone={trouble.tone}>{trouble.text}</SignalNodeMeta>
      ) : (
        <SignalNodeMeta>
          <EyeIcon />
          {channel.viewers?.toLocaleString('en-GB')} watching
        </SignalNodeMeta>
      )}
    </Swap>
  );
};

const MapChannel: FC<ChannelProps> = ({ channel }) => {
  const thing = useSignalThing({ kind: 'channel', id: channel.id });
  return (
    <SignalNode
      id={channel.id}
      status={channel.status}
      off={channel.off}
      className="-mx-2 w-[calc(100%+1rem)] rounded-md px-2 hover:bg-muted/60"
      {...thing}
    >
      <SignalNodeIcon>
        <PlatformIcon platform={channel.platform} />
      </SignalNodeIcon>
      <SignalNodeBody>
        <SignalNodeTitle>{channel.handle}</SignalNodeTitle>
        <ChannelNote channel={channel} />
      </SignalNodeBody>
      <Appear when={!channel.off && channel.status !== 'affected'}>
        <SignalBars level={channel.level} status={channel.status} />
      </Appear>
    </SignalNode>
  );
};

interface BroadcastProps {
  broadcast: SignalBroadcast;
}

const BroadcastSummary: FC<BroadcastProps> = ({ broadcast }) => {
  const trouble = broadcastTrouble(broadcast);
  return (
    <>
      <SignalAspect data-signal-port width={broadcast.width} height={broadcast.height} />
      <SignalNodeBody>
        <SignalNodeTitle className="font-medium">{broadcast.name}</SignalNodeTitle>
        <Reveal when={trouble !== null}>
          <SignalNodeMeta tone="destructive">{trouble}</SignalNodeMeta>
        </Reveal>
        <Reveal when={broadcast.recording && !trouble}>
          <SignalNodeFlag tone="recording">Recording</SignalNodeFlag>
        </Reveal>
      </SignalNodeBody>
    </>
  );
};

const MapBroadcast: FC<BroadcastProps> = ({ broadcast }) => {
  const thing = useSignalThing({ kind: 'broadcast', id: broadcast.id });
  const layer = useSignalBroadcastLayer();
  if (!layer) {
    return (
      <SignalNode id={broadcast.id} status={broadcast.status} variant="card" className="items-start" {...thing}>
        <BroadcastSummary broadcast={broadcast} />
      </SignalNode>
    );
  }
  const { onClick, onKeyDown, role, ...header } = thing;
  const Actions = layer.actions;
  const Body = layer.body;
  return (
    <SignalNode id={broadcast.id} status={broadcast.status} variant="card" className="flex-col items-stretch">
      <div className="flex w-full items-start gap-2">
        <div
          {...header}
          {...pressable(onClick, onKeyDown)}
          // What it's given (a link's role, say) has the last word, as on a node.
          {...(role === undefined ? {} : { role })}
          className={cn('-m-1 flex min-w-0 flex-1 items-start gap-2 rounded-md p-1', onClick && PRESSABLE)}
        >
          <BroadcastSummary broadcast={broadcast} />
        </div>
        {Actions && <Actions broadcast={broadcast} />}
      </div>
      {Body && <Body broadcast={broadcast} />}
    </SignalNode>
  );
};

interface SourceProps {
  source: SourceView;
  kind: 'camera' | 'ingest';
}

const MapSource: FC<SourceProps> = ({ source, kind }) => {
  const thing = useSignalThing({ kind, id: source.id });
  return (
    <SignalNode id={source.id} status={source.seen} variant="pill" className="hover:bg-muted/60" {...thing}>
      <SignalNodeIcon>
        <SourceIcon kind={source.kind} />
      </SignalNodeIcon>
      <SignalNodeTitle className="flex-1">{source.name}</SignalNodeTitle>
      <Appear when={sourceTrouble(source) !== null}>
        <SignalNodeFlag tone="destructive">Not sending</SignalNodeFlag>
      </Appear>
      <SignalHealth status={source.seen} />
    </SignalNode>
  );
};

interface GroupJoinProps {
  shown: boolean;
}

const GroupJoin: FC<GroupJoinProps> = ({ shown }) => {
  const group = useSignalGroup();
  if (!group.open && !shown) return null;
  return <SignalJoin id={joinId(group.id)} lifted className="top-2.5 left-0" />;
};

interface SubgroupProps {
  subgroup: SubgroupView;
}

/**
 * A subgroup: a label among its network's cameras, shut to a line as its network is; its wire, and its cameras' when
 * open, run to the network's point on the rail like any camera's.
 */
const MapSubgroup: FC<SubgroupProps> = ({ subgroup }) => {
  return (
    <SignalGroup id={subgroup.id}>
      <SignalGroupTrigger
        render={
          <SignalNode id={subgroup.id} status={subgroup.status} className="h-7 gap-1.5 rounded-md text-custom-12" />
        }
      >
        <SignalNodeIcon>
          <FolderSimpleIcon />
        </SignalNodeIcon>
        <span className="truncate">{subgroup.name}</span>
        <SignalGroupCaret />
        <Appear when={subgroup.trouble !== null}>
          <span className="text-custom-11 text-destructive">{subgroup.trouble}</span>
        </Appear>
        <SignalGroupShut className="ml-auto">
          <SignalDots statuses={subgroup.sources.map(source => source.seen)} className="flex-nowrap" />
        </SignalGroupShut>
      </SignalGroupTrigger>
      <SignalGroupMembers variant="raised" className="pl-6">
        {subgroup.sources.map(source => (
          <SignalGroupMember key={source.id} kept={subgroup.stopped.some(each => each.id === source.id)}>
            <MapSource source={source} kind="camera" />
          </SignalGroupMember>
        ))}
      </SignalGroupMembers>
    </SignalGroup>
  );
};

interface NetworkProps {
  group: GroupView;
  network: SignalNetwork;
}

const MapNetworkNote: FC<NetworkProps> = ({ group, network }) => {
  const thing = useSignalThing({ kind: 'agent', id: network.agentId ?? '' });
  return (
    <SignalGroupNote tone={group.trouble ? 'destructive' : 'default'} {...(network.agentId ? thing : {})}>
      {group.trouble ?? network.agent}
    </SignalGroupNote>
  );
};

const MapNetwork: FC<NetworkProps> = ({ group, network }) => {
  return (
    <SignalGroup id={group.id} className="relative gap-0">
      <GroupJoin shown={group.stopped.length > 0} />
      <SignalGroupTrigger
        render={<SignalNode id={group.id} status={group.status} className="h-5 gap-1.5 rounded-sm text-custom-12" />}
      >
        <SignalNodeIcon className={cn('transition-colors duration-300', group.down && 'text-destructive')}>
          {group.down ? <NetworkXIcon /> : <NetworkIcon />}
        </SignalNodeIcon>
        <span className="font-medium">{group.name}</span>
        <SignalGroupCaret />
        <SignalGroupShut className="ml-auto">
          <SignalDots statuses={group.sources.map(source => source.seen)} className="flex-nowrap" />
        </SignalGroupShut>
      </SignalGroupTrigger>
      <MapNetworkNote group={group} network={network} />
      <SignalGroupShutContent variant="raised">
        {group.subgroups
          .flatMap(subgroup => subgroup.stopped)
          .map(source => (
            <MapSource key={source.id} source={source} kind="camera" />
          ))}
      </SignalGroupShutContent>
      {group.subgroups.length > 0 && (
        <SignalGroupContent variant="raised">
          {group.subgroups.map(subgroup => (
            <MapSubgroup key={subgroup.id} subgroup={subgroup} />
          ))}
        </SignalGroupContent>
      )}
      <SignalGroupMembers variant="raised">
        {group.ungrouped.map(source => (
          <SignalGroupMember key={source.id} kept={group.stopped.some(each => each.id === source.id)}>
            <MapSource source={source} kind="camera" />
          </SignalGroupMember>
        ))}
      </SignalGroupMembers>
    </SignalGroup>
  );
};

interface GroupProps {
  group: GroupView;
}

const MapIngests: FC<GroupProps> = ({ group }) => {
  return (
    <SignalGroup id={group.id} open className="relative gap-0">
      <SignalNode id={group.id} status={group.status} className="h-5 gap-1.5 rounded-sm text-custom-12">
        <SignalNodeIcon className="transition-colors duration-300">
          <ArrowSquareInIcon />
        </SignalNodeIcon>
        <span className="font-medium">{group.name}</span>
      </SignalNode>
      <SignalGroupNote>pushed from anywhere</SignalGroupNote>
      <SignalGroupContent variant="raised">
        {group.ungrouped.map(source => (
          <MapSource key={source.id} source={source} kind="ingest" />
        ))}
      </SignalGroupContent>
    </SignalGroup>
  );
};

const MapGroup: FC<GroupProps> = ({ group }) => {
  if (group.network === null) return <MapIngests group={group} />;
  return <MapNetwork group={group} network={group.network} />;
};

interface AttentionProps {
  /** How many are in it: none, and there's no lane. */
  count: number;
  children: ReactNode;
}

/** A column's lane for what needs looking at, there while anything does. */
const Attention: FC<AttentionProps> = ({ count, children }) => {
  if (count === 0) return null;
  return (
    <SignalLane>
      <SignalLaneHeader>
        Needs attention
        <SignalColumnCount className="text-destructive/70">{count}</SignalColumnCount>
      </SignalLaneHeader>
      {children}
    </SignalLane>
  );
};

export interface SignalMapLayoutProps {
  children: ReactNode;
}

export const SignalMapLayout: FC<SignalMapLayoutProps> = ({ children }) => {
  return (
    <SignalMap className="min-w-0 px-2 pt-1 pb-6">
      {children}
      <SignalLinks />
    </SignalMap>
  );
};

export interface SignalMapColumnProps {
  children?: ReactNode;
}

export const SignalMapChannels: FC<SignalMapColumnProps> = ({ children }) => {
  const { system } = useSignalTopology();
  const troubled = system.channels.filter(channelTroubled);
  const steady = system.channels.filter(channel => !channelTroubled(channel));
  return (
    <SignalColumn className={COLUMN}>
      <SignalColumnHeader>
        <SignalPlace thing={{ kind: 'column', id: 'channels' }}>Channels</SignalPlace>
        <SignalColumnCount>{system.channels.length}</SignalColumnCount>
      </SignalColumnHeader>
      <SignalColumnContent>
        <Attention count={troubled.length}>
          {troubled.map(channel => (
            <SignalColumnItem key={channel.id} id={channel.id}>
              <MapChannel channel={channel} />
            </SignalColumnItem>
          ))}
        </Attention>
        {steady.map(channel => (
          <SignalColumnItem key={channel.id} id={channel.id}>
            <MapChannel channel={channel} />
          </SignalColumnItem>
        ))}
        {children}
      </SignalColumnContent>
    </SignalColumn>
  );
};

export const SignalMapBroadcasts: FC<SignalMapColumnProps> = ({ children }) => {
  const { system } = useSignalTopology();
  const troubled = system.broadcasts.filter(broadcastTroubled);
  const steady = system.broadcasts.filter(broadcast => !broadcastTroubled(broadcast));
  return (
    <SignalColumn className={COLUMN}>
      <SignalColumnHeader>
        <SignalPlace thing={{ kind: 'column', id: 'broadcasts' }}>Broadcasts</SignalPlace>
        <SignalColumnCount>{system.broadcasts.length}</SignalColumnCount>
      </SignalColumnHeader>
      <SignalColumnContent gap={4} order={3}>
        <Attention count={troubled.length}>
          {troubled.map(broadcast => (
            <SignalColumnItem key={broadcast.id} id={broadcast.id}>
              <MapBroadcast broadcast={broadcast} />
            </SignalColumnItem>
          ))}
        </Attention>
        {steady.map(broadcast => (
          <SignalColumnItem key={broadcast.id} id={broadcast.id}>
            <MapBroadcast broadcast={broadcast} />
          </SignalColumnItem>
        ))}
        {children}
      </SignalColumnContent>
    </SignalColumn>
  );
};

interface GatewayHeadProps {
  gateway: SignalGateway;
}

const MapGatewayHead: FC<GatewayHeadProps> = ({ gateway }) => {
  const thing = useSignalThing({ kind: 'gateway', id: gateway.id });
  return (
    <SignalRailHead label={gateway.name} {...thing}>
      <GatewayIcon gateway={gateway} />
    </SignalRailHead>
  );
};

export const SignalMapGateways: FC = () => {
  const { system } = useSignalTopology();
  return (
    <SignalRails>
      {system.gateways.map((gateway, index) => (
        <SignalRail key={gateway.id} id={gateway.id} gather="left" step={index} permanent={index === 0}>
          <MapGatewayHead gateway={gateway} />
        </SignalRail>
      ))}
    </SignalRails>
  );
};

export const SignalMapSources: FC<SignalMapColumnProps> = ({ children }) => {
  const { system, groups } = useSignalTopology();
  const troubled = groups.filter(groupTroubled);
  const steady = groups.filter(group => !groupTroubled(group));
  return (
    <SignalColumn className={COLUMN}>
      <SignalColumnHeader>
        <SignalPlace thing={{ kind: 'column', id: 'sources' }}>Sources</SignalPlace>
        <SignalColumnCount>{system.cameras.length + system.ingests.length}</SignalColumnCount>
      </SignalColumnHeader>
      <SignalColumnContent gap={5} order={5}>
        <Attention count={troubled.length}>
          {troubled.map(group => (
            <SignalColumnItem key={group.id} id={group.id}>
              <MapGroup group={group} />
            </SignalColumnItem>
          ))}
        </Attention>
        {steady.map(group => (
          <SignalColumnItem key={group.id} id={group.id}>
            <MapGroup group={group} />
          </SignalColumnItem>
        ))}
        {children}
      </SignalColumnContent>
    </SignalColumn>
  );
};

export const SignalMapView: FC = () => {
  return (
    <SignalMapLayout>
      <SignalMapChannels />
      <SignalMapBroadcasts />
      <SignalMapGateways />
      <SignalMapSources />
    </SignalMapLayout>
  );
};
