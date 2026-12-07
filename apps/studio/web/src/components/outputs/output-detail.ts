import type { Agent, Channel, Network, Output } from '@conservationtv/studio-sdk';

import {
  deviceSubjectId,
  forwardSubjectId,
  previewSubjectId,
  programSubjectId,
  recorderSubjectId
} from '@/components/devices/subjects';
import type { ListedGateway } from '@/components/gateways/gateways';
import {
  nodeStatusesOf,
  overallStatus,
  placeTopology,
  statusOfSubject,
  type NodeStatus,
  type OverallStatus,
  type SubjectStatuses,
  type Topology,
  type UnplacedNode
} from '@/components/streams/topology';
import type { ListedShow } from '@/queries/shows';

export type OutputForward = Output['forwards'][number];
export type OutputPreview = Output['previews'][number];
export type OutputRecorder = Output['recorders'][number];

export interface OutputDetailInputs {
  output: Output;
  shows: ListedShow[];
  agents: Agent[];
  channels: Channel[];
  gateways: ListedGateway[];
  networks: Network[];
  statuses: SubjectStatuses;
}

export interface OutputAgent {
  deviceId: string;
  agent: Agent | undefined;
  name: string;
  status: NodeStatus;
}

export interface ForwardPart {
  forward: OutputForward;
  channel: Channel | undefined;
  name: string;
  status: NodeStatus;
}

export interface PreviewPart {
  preview: OutputPreview;
  gateway: ListedGateway | undefined;
  name: string;
  network: string | null;
  status: NodeStatus;
}

export interface OutputLiveness {
  status: NodeStatus;
  label: string;
}

export interface OutputDetail {
  output: Output;
  /** The show it follows, under `show` control: undefined for none, or one the organisation no longer lists. */
  show: ListedShow | undefined;
  encoding: string;
  agent: OutputAgent | null;
  programmeStatus: NodeStatus;
  forwards: ForwardPart[];
  previews: PreviewPart[];
  /** Its recorder: an output has at most one of each kind, and `obs` is the only kind. */
  recorder: OutputRecorder | undefined;
  recorderStatus: NodeStatus;
  liveForwardCount: number;
  topology: Topology;
  statuses: Map<string, NodeStatus>;
  liveness: OutputLiveness;
}

/** An output's programme encoding as a short label: its height and frame rate, then its bitrate. */
export function encodingOf(output: Pick<Output, 'height' | 'fps' | 'bitrateKbps'>): string {
  return `${output.height}p${output.fps} · ${output.bitrateKbps} kbps`;
}

const AGENT_ID = 'agent';
const PROGRAMME_ID = 'programme';

/**
 * The output laid out, each part's status as the organisation's status judges it (failures upstream flowing
 * downstream), and one status for it all.
 */
export function outputDetailOf({
  output,
  shows,
  agents,
  channels,
  gateways,
  networks,
  statuses: judged
}: OutputDetailInputs): OutputDetail {
  const outputAgent = output.device ? agents.find(agent => agent.id === output.device?.deviceId) : undefined;
  const topology = placeTopology(outputNodes({ output, outputAgent, channels, gateways }), networks);
  const statuses = nodeStatusesOf(topology.nodes, judged);
  const statusOf = (id: string): NodeStatus => statuses.get(id) ?? 'unknown';
  const forwards = output.forwards.map(forward => forwardPartOf(forward, channels, statusOf(forward.id)));
  const previews = output.previews.map(preview => previewPartOf(preview, gateways, networks, statusOf(preview.id)));
  const recorder = output.recorders[0];
  const agent = output.device && {
    deviceId: output.device.deviceId,
    agent: outputAgent,
    name: outputAgent?.device?.name ?? 'Removed agent',
    status: statusOf(AGENT_ID)
  };
  return {
    output,
    show: shows.find(show => show.id === output.showId),
    encoding: encodingOf(output),
    agent,
    programmeStatus: statusOf(PROGRAMME_ID),
    forwards,
    previews,
    recorder,
    recorderStatus: recorder ? statusOfSubject(judged.own, recorderSubjectId(recorder.id)) : 'unknown',
    liveForwardCount: output.forwards.filter(forward => forward.enabled).length,
    topology,
    statuses,
    liveness: livenessOf(output, topology, statuses)
  };
}

function forwardPartOf(forward: OutputForward, channels: Channel[], status: NodeStatus): ForwardPart {
  const channel = channels.find(candidate => candidate.id === forward.channelId);
  return { forward, channel, name: channel?.name ?? 'Removed channel', status };
}

function previewPartOf(
  preview: OutputPreview,
  gateways: ListedGateway[],
  networks: Network[],
  status: NodeStatus
): PreviewPart {
  const gateway = gateways.find(candidate => candidate.id === preview.gatewayId);
  const network = networks.find(candidate => candidate.id === gateway?.networkId);
  return { preview, gateway, name: gateway?.name ?? 'Unknown gateway', network: network?.name ?? null, status };
}

interface OutputNodeInputs {
  output: Output;
  outputAgent: Agent | undefined;
  channels: Channel[];
  gateways: ListedGateway[];
}

function outputNodes({ output, outputAgent, channels, gateways }: OutputNodeInputs): UnplacedNode[] {
  if (!output.device) return [];
  const networkId = outputAgent?.device?.networkId ?? outputAgent?.networkId ?? null;
  const agent: UnplacedNode = {
    id: AGENT_ID,
    subjectId: deviceSubjectId(output.device.deviceId),
    label: outputAgent?.device?.name ?? 'Removed agent',
    kind: 'server',
    networkId,
    parentId: null,
    recording: false,
    off: false
  };
  const programme: UnplacedNode = {
    id: PROGRAMME_ID,
    subjectId: programSubjectId(output.id),
    label: `Programme · ${output.height}p${output.fps}`,
    kind: 'programme',
    networkId,
    parentId: AGENT_ID,
    recording: output.recorders.length > 0,
    off: false
  };
  const forwards = output.forwards.map((forward): UnplacedNode => {
    const channel = channels.find(candidate => candidate.id === forward.channelId);
    return {
      id: forward.id,
      subjectId: forwardSubjectId(forward.id),
      label: channel?.name ?? 'Removed channel',
      kind: channel?.kind === 'twitch' ? 'twitch' : 'channel',
      networkId: null,
      parentId: PROGRAMME_ID,
      recording: false,
      off: !forward.enabled
    };
  });
  const previews = output.previews.map((preview): UnplacedNode => {
    const gateway = gateways.find(candidate => candidate.id === preview.gatewayId);
    const previewNetworkId = gateway?.networkId ?? null;
    return {
      id: preview.id,
      subjectId: previewSubjectId(preview.id),
      label: gateway?.name ?? 'Unknown gateway',
      kind: previewNetworkId ? 'server' : 'cloud',
      networkId: previewNetworkId,
      parentId: PROGRAMME_ID,
      recording: false,
      off: false
    };
  });
  return [agent, programme, ...previews, ...forwards];
}

const outputLabels = {
  ok: 'Going out',
  degraded: 'Going out, degraded',
  unknown: 'No reports',
  failing: 'Failing',
  idle: 'Idle',
  off: 'Switched off'
} satisfies Record<OverallStatus, string>;

function livenessOf(output: Output, topology: Topology, statuses: Map<string, NodeStatus>): OutputLiveness {
  if (!output.device) return { status: 'unknown', label: 'No agent' };
  const on = topology.nodes.filter(node => !node.off).map(node => statuses.get(node.id) ?? 'unknown');
  const status = overallStatus(on);
  return { status, label: outputLabels[status] };
}

/**
 * What a choice of input gateway means, in a line: each stream from the nearest delivery its agent reaches (the empty
 * string, automatic), or every stream from that one gateway alone, which an agent reaches only from its network when
 * it is on one (apps/studio/api/src/gateways/delivery.ts).
 */
export function inputGatewayHintOf(gatewayId: string, gateways: ListedGateway[], networks: Network[]): string {
  if (gatewayId === '') {
    return 'Each stream from the nearest delivery its agent reaches: its own site’s gateway, then conservation.tv, then the rest of the internet.';
  }
  const gateway = gateways.find(candidate => candidate.id === gatewayId);
  const name = gateway?.name ?? 'that gateway';
  const network = networks.find(candidate => candidate.id === gateway?.networkId);
  const where = network ? `, which only an agent on ${network.name} reaches` : ', over the internet';
  return `Every stream from ${name} alone${where}. A stream not delivered there shows its card on this output.`;
}
