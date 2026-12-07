import type { Topology } from '@conservationtv/studio-sdk';

import {
  channelSubjectId,
  deviceSubjectId,
  exposureSubjectId,
  forwardSubjectId,
  programSubjectId
} from '@/components/devices/subjects';
import type {
  SignalBroadcast,
  SignalChannel,
  SignalGateway,
  SignalNetwork,
  SignalSource,
  SignalStatus,
  SignalSystem
} from '@/components/signal/signal-system';
import { statusOfSubject, type SubjectStatuses } from '@/components/streams/topology';

type TopologyDevice = Topology['devices'][number];
type TopologyOutput = Topology['outputs'][number];

const BROADCAST_GATEWAY = 'conservationtv';

type StatusOf = (subjectId: string) => SignalStatus;

const SEVERITY = {
  off: 0,
  idle: 1,
  unknown: 2,
  ok: 3,
  degraded: 4,
  affected: 5,
  failing: 6
} satisfies Record<SignalStatus, number>;

function worstStatus(statuses: SignalStatus[]): SignalStatus {
  return statuses.reduce<SignalStatus>(
    (worst, each) => (SEVERITY[each] > SEVERITY[worst] ? each : worst),
    statuses[0] ?? 'unknown'
  );
}

function sourceStatusOf(topology: Topology, deviceId: string, statusOf: StatusOf): SignalStatus {
  const exposures = topology.streams
    .filter(stream => stream.sourceDeviceId === deviceId)
    .flatMap(stream => stream.exposures.map(exposure => statusOf(exposureSubjectId(exposure.id))));
  return exposures.length > 0 ? worstStatus(exposures) : statusOf(deviceSubjectId(deviceId));
}

function placementsOf(topology: Topology) {
  return topology.shows.flatMap(show => {
    const placed = new Set(show.placed);
    return topology.streams.flatMap(stream =>
      stream.exposures
        .filter(exposure => placed.has(exposure.id))
        .map(exposure => ({ showId: show.id, stream, gatewayId: exposure.gatewayId }))
    );
  });
}

function broadcastOf(
  output: TopologyOutput,
  devices: Map<string, TopologyDevice>,
  statusOf: StatusOf
): SignalBroadcast {
  const agent = output.device ? devices.get(output.device.deviceId) : undefined;
  return {
    id: output.id,
    name: output.name,
    width: output.width,
    height: output.height,
    recording: output.recorders.length > 0,
    agent: agent?.name ?? 'No agent',
    showId: output.control === 'show' ? (output.showId ?? undefined) : undefined,
    status: output.device ? statusOf(programSubjectId(output.id)) : 'unknown'
  };
}

function channelsOf(topology: Topology, broadcasts: SignalBroadcast[], statusOf: StatusOf): SignalChannel[] {
  const channels = new Map(topology.channels.map(channel => [channel.id, channel]));
  const broadcastStatus = new Map(broadcasts.map(broadcast => [broadcast.id, broadcast.status]));
  return topology.outputs.flatMap(output =>
    output.forwards.flatMap((forward): SignalChannel[] => {
      const channel = channels.get(forward.channelId);
      if (!channel) return [];
      const own = worstStatus([statusOf(forwardSubjectId(forward.id)), statusOf(channelSubjectId(channel.id))]);
      const status = broadcastStatus.get(output.id) === 'failing' ? 'affected' : own;
      return [
        {
          id: forward.id,
          platform: channel.kind,
          handle: channel.kind === 'twitch' && channel.externalLogin ? `/${channel.externalLogin}` : channel.name,
          broadcast: output.id,
          status,
          level: status === 'ok' ? 3 : status === 'degraded' ? 1 : 0,
          off: !forward.enabled
        }
      ];
    })
  );
}

function networksOf(topology: Topology, devices: Map<string, TopologyDevice>, statusOf: StatusOf): SignalNetwork[] {
  return topology.networks.map(network => {
    const agent = network.activeAgent ? devices.get(network.activeAgent.id) : undefined;
    return {
      id: network.id,
      name: network.name,
      agent: agent?.name ?? 'No active agent',
      agentId: agent?.id,
      status: agent ? statusOf(deviceSubjectId(agent.id)) : 'unknown'
    };
  });
}

type Placement = ReturnType<typeof placementsOf>[number];

interface Rails {
  gateways: SignalGateway[];
  read: Map<string, string>;
}

function railsOf(topology: Topology, placements: Placement[]): Rails {
  const builtin = topology.gateways.find(gateway => gateway.id === BROADCAST_GATEWAY);
  const first: SignalGateway = { id: BROADCAST_GATEWAY, name: builtin?.name ?? 'conservation.tv', hosted: true };
  const internet = new Map(
    topology.gateways.filter(gateway => gateway.networkId === null).map(gateway => [gateway.id, gateway])
  );
  const read = new Map<string, string>();
  const others: SignalGateway[] = [];
  for (const { stream, gatewayId } of placements) {
    const gateway = internet.get(gatewayId);
    if (!gateway || gateway.id === first.id) continue;
    if (!others.some(each => each.id === gateway.id))
      others.push({ id: gateway.id, name: gateway.name, hosted: gateway.builtin });
    const source = stream.sourceDeviceId;
    if (source !== null && !read.has(source)) read.set(source, gateway.id);
  }
  return { gateways: [first, ...others], read };
}

function sourceKindOf(device: TopologyDevice): SignalSource['kind'] {
  if (device.kind === 'camera') return 'camera';
  if (device.kind === 'browser') return 'browser';
  return 'rtmp';
}

export function signalSystemOf(topology: Topology, statuses: SubjectStatuses): SignalSystem {
  const statusOf: StatusOf = subjectId => statusOfSubject(statuses.status, subjectId);
  const devices = new Map(topology.devices.map(device => [device.id, device]));
  const placements = placementsOf(topology);
  const broadcasts = topology.outputs.map(output => broadcastOf(output, devices, statusOf));
  const networks = networksOf(topology, devices, statusOf);
  const networkAgents = new Map(networks.map(network => [network.id, network.agent]));

  const following = (showId: string) =>
    topology.outputs.filter(output => output.control === 'show' && output.showId === showId).map(output => output.id);
  const feedsOf = (deviceId: string) => [
    ...new Set(
      placements.filter(({ stream }) => stream.sourceDeviceId === deviceId).flatMap(({ showId }) => following(showId))
    )
  ];
  const rails = railsOf(topology, placements);
  const sourceOf = (device: TopologyDevice, network: string | undefined): SignalSource => ({
    id: device.id,
    name: device.name,
    device: network ? (networkAgents.get(network) ?? '') : device.kind,
    kind: sourceKindOf(device),
    status: sourceStatusOf(topology, device.id, statusOf),
    feeds: feedsOf(device.id),
    network,
    gateway: rails.read.get(device.id)
  });

  const onNetwork = (device: TopologyDevice) =>
    device.kind === 'camera' && device.networkId !== null && networkAgents.has(device.networkId);
  const cameras = topology.devices.filter(onNetwork).map(device => sourceOf(device, device.networkId ?? undefined));
  const streamed = new Set(topology.streams.flatMap(stream => (stream.sourceDeviceId ? [stream.sourceDeviceId] : [])));
  const ingests = topology.devices
    .filter(device => streamed.has(device.id) && !onNetwork(device))
    .map(device => sourceOf(device, undefined));

  return {
    channels: channelsOf(topology, broadcasts, statusOf),
    broadcasts,
    gateways: rails.gateways,
    networks,
    cameras,
    subgroups: [],
    ingests
  };
}
