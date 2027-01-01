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
import type { Decision } from '@/queries/controller';

// The signal view's system from an organisation's real topology (`organisations.topology.get`): its outputs as the
// broadcasts, each a programme going out from OBS on an agent; each output's forwards as the channels they go out to;
// its networks with their active agents, the cameras on them and the other devices streams come from; and the
// internet-facing gateways its shows read them at. A source feeds the outputs following a show that places one of its
// streams (each show's `placed`), and none otherwise. An output driven from outside the studio follows no show, so
// nothing feeds it: it starts the way out on its own. Each thing's status is its subject's as the organisation's status
// judges it (`organisations.status.get`, `subjectStatusesOf`). Pure; the queries that read both hand them here.

type TopologyDevice = Topology['devices'][number];
type TopologyOutput = Topology['outputs'][number];

/** The built-in gateway a show reads its streams from (apps/studio/api/src/shows/broadcast.ts). */
const BROADCAST_GATEWAY = 'conservationtv';

/** Something's status, by its subject. */
type StatusOf = (subjectId: string) => SignalStatus;

// What isn't judged says least: only when nothing else is known does a group read as off, then idle, then unknown.
const SEVERITY = {
  off: 0,
  idle: 1,
  unknown: 2,
  ok: 3,
  degraded: 4,
  affected: 5,
  failing: 6
} satisfies Record<SignalStatus, number>;

/** The worst of `statuses`: unknown only when nothing is known, and when there are none. */
function worstStatus(statuses: SignalStatus[]): SignalStatus {
  return statuses.reduce<SignalStatus>(
    (worst, each) => (SEVERITY[each] > SEVERITY[worst] ? each : worst),
    statuses[0] ?? 'unknown'
  );
}

/**
 * A source's status from its streams' deliveries, as the state consumer judges a stream by its parts: nothing reports
 * about a camera itself. A device no delivered stream comes from is as its own subject says, if anything does.
 */
function sourceStatusOf(topology: Topology, deviceId: string, statusOf: StatusOf): SignalStatus {
  const exposures = topology.streams
    .filter(stream => stream.sourceDeviceId === deviceId)
    .flatMap(stream => stream.exposures.map(exposure => statusOf(exposureSubjectId(exposure.id))));
  return exposures.length > 0 ? worstStatus(exposures) : statusOf(deviceSubjectId(deviceId));
}

/** What each show places: the streams it reads, and the gateway it reads each at. */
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

/** The controller's last decision for each network and output, by its ID. */
type Decisions = ReadonlyMap<string, Decision>;

/** Why a network's or an output's agent holds it, in a line, as the controller's last decision for it says. */
function heldOf(decision: Decision | undefined, devices: Map<string, TopologyDevice>): string | undefined {
  if (decision === undefined) return undefined;
  const since = new Date(decision.decidedAt).toLocaleString();
  if (decision.cause === 'command') return `Chosen ${since}`;
  const previous = decision.previousDeviceId ? devices.get(decision.previousDeviceId)?.name : undefined;
  const from = previous ? ` from ${previous}` : '';
  const why = decision.detail ? `: ${decision.detail.toLowerCase()}` : '';
  return `Took over${from} ${since}${why}`;
}

function broadcastOf(
  output: TopologyOutput,
  devices: Map<string, TopologyDevice>,
  statusOf: StatusOf,
  decisions: Decisions
): SignalBroadcast {
  const agent = output.device ? devices.get(output.device.deviceId) : undefined;
  return {
    id: output.id,
    name: output.name,
    width: output.width,
    height: output.height,
    recording: output.recorders.length > 0,
    agent: agent?.name ?? 'No connector',
    held: heldOf(decisions.get(output.id), devices),
    showId: output.control === 'show' ? (output.showId ?? undefined) : undefined,
    // With no agent, nothing runs it to report on it.
    status: output.device ? statusOf(programSubjectId(output.id)) : 'unknown'
  };
}

/** An output's forwards, each as the channel it goes out to: a channel forwarded by two outputs is there twice. */
function channelsOf(topology: Topology, broadcasts: SignalBroadcast[], statusOf: StatusOf): SignalChannel[] {
  const channels = new Map(topology.channels.map(channel => [channel.id, channel]));
  const broadcastStatus = new Map(broadcasts.map(broadcast => [broadcast.id, broadcast.status]));
  return topology.outputs.flatMap(output =>
    output.forwards.flatMap((forward): SignalChannel[] => {
      const channel = channels.get(forward.channelId);
      if (!channel) return [];
      // How the forward to it is sending, and whether the platform has it live.
      const own = worstStatus([statusOf(forwardSubjectId(forward.id)), statusOf(channelSubjectId(channel.id))]);
      // Nothing reaches a channel whose output is down.
      const status = broadcastStatus.get(output.id) === 'failing' ? 'affected' : own;
      return [
        {
          id: forward.id,
          platform: channel.kind,
          handle: channel.kind === 'twitch' && channel.externalLogin ? `/${channel.externalLogin}` : channel.name,
          broadcast: output.id,
          status,
          // Nothing measures how well a channel receives yet: full while it reports healthy, one bar while degraded.
          level: status === 'ok' ? 3 : status === 'degraded' ? 1 : 0,
          off: !forward.enabled
        }
      ];
    })
  );
}

function networksOf(
  topology: Topology,
  devices: Map<string, TopologyDevice>,
  statusOf: StatusOf,
  decisions: Decisions
): SignalNetwork[] {
  return topology.networks.map(network => {
    const agent = network.activeAgent ? devices.get(network.activeAgent.id) : undefined;
    return {
      id: network.id,
      name: network.name,
      agent: agent?.name ?? 'No active connector',
      agentId: agent?.id,
      held: heldOf(decisions.get(network.id), devices),
      // With no active agent, nothing on the network is being looked after, nor known to be down.
      status: agent ? statusOf(deviceSubjectId(agent.id)) : 'unknown'
    };
  });
}

type Placement = ReturnType<typeof placementsOf>[number];

interface Rails {
  gateways: SignalGateway[];
  /** The gateway each source is read at, by the source's device, when it isn't the first. */
  read: Map<string, string>;
}

/**
 * The internet-facing gateways the shows read their streams at, as rails: a gateway on a network (an agent's
 * MediaMTX, say) is how a stream leaves its site, not where a show reads it, so it is never one. The built-in
 * gateway comes first, and every source runs along it unless it is read elsewhere; then any other gateway on the
 * internet that a placed stream is read at, which is the rail of that stream's source alone: two cameras on one
 * network may be read at different gateways. A source's first such stream decides its rail.
 */
function railsOf(topology: Topology, placements: Placement[]): Rails {
  const builtin = topology.gateways.find(gateway => gateway.id === BROADCAST_GATEWAY);
  const first: SignalGateway = { id: BROADCAST_GATEWAY, name: builtin?.name ?? 'conservation.tv', hosted: true };
  const internet = new Map(
    topology.gateways.filter(gateway => gateway.networkId === null).map(gateway => [gateway.id, gateway])
  );
  const read = new Map<string, string>();
  const others: SignalGateway[] = [];
  for (const { stream, gatewayId } of placements) {
    // Read at the first rail, or somewhere not on the internet: nothing to add. Otherwise it is a rail of its own the
    // first time any stream is read there, and the rail of the stream's source unless that has one already.
    const gateway = internet.get(gatewayId);
    if (!gateway || gateway.id === first.id) continue;
    if (!others.some(each => each.id === gateway.id))
      others.push({ id: gateway.id, name: gateway.name, hosted: gateway.builtin });
    const source = stream.sourceDeviceId;
    if (source !== null && !read.has(source)) read.set(source, gateway.id);
  }
  return { gateways: [first, ...others], read };
}

/** The kind of source a device that streams come from is, as the view draws it. */
function sourceKindOf(device: TopologyDevice): SignalSource['kind'] {
  if (device.kind === 'camera') return 'camera';
  if (device.kind === 'browser') return 'browser';
  return 'rtmp';
}

export function signalSystemOf(
  topology: Topology,
  statuses: SubjectStatuses,
  decisions: Decisions = new Map()
): SignalSystem {
  const statusOf: StatusOf = subjectId => statusOfSubject(statuses.status, subjectId);
  const devices = new Map(topology.devices.map(device => [device.id, device]));
  const placements = placementsOf(topology);
  const broadcasts = topology.outputs.map(output => broadcastOf(output, devices, statusOf, decisions));
  const networks = networksOf(topology, devices, statusOf, decisions);
  const networkAgents = new Map(networks.map(network => [network.id, network.agent]));

  // What a show places feeds the outputs following it; an output driven from outside follows none.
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

  // A camera on one of the networks sits in it; any other device a stream comes from pushes from anywhere.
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
