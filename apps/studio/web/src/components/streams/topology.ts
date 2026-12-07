import type { Status } from '@conservationtv/studio-sdk';

export type NodeKind = 'camera' | 'server' | 'cloud' | 'programme' | 'twitch' | 'channel';

/**
 * `ok`: reporting healthy. `unknown`: nothing reported yet, or nothing to judge by. `degraded`: working, but not as it
 * should, such as dropping frames. `failing`: reporting unhealthy, or gone quiet. `affected`: fed by a failing node.
 * `idle`: on, but nothing is asking for it, so it isn't judged. `off`: switched off, so it isn't either.
 */
export type NodeStatus = 'ok' | 'unknown' | 'degraded' | 'failing' | 'affected' | 'idle' | 'off';

export interface TopologyNode {
  id: string;
  /** What reports about it: `device:<id>`, `exposure:<id>`, `program:<id>`, `forward:<id>` or `preview:<id>`. */
  subjectId: string;
  label: string;
  kind: NodeKind;
  /** The network it is on, or null for the internet. */
  networkId: string | null;
  parentId: string | null;
  indent: number;
  recording: boolean;
  /** Whether it is switched off, as an output's forward can be: it stays in place, but nothing is sent to it. */
  off: boolean;
}

/** A network, or the internet, and the nodes on it, in delivery order. */
export interface TopologySection {
  networkId: string | null;
  label: string;
  nodes: TopologyNode[];
}

export interface Topology {
  /** Every node, in delivery order. */
  nodes: TopologyNode[];
  sections: TopologySection[];
}

interface ExposureInput {
  id: string;
  gatewayId: string;
  upstreamExposureId: string | null;
}
interface RecorderInput {
  exposureId: string;
}
interface StreamInput {
  sourceDeviceId: string | null;
  exposures: ExposureInput[];
  recorders: RecorderInput[];
}
interface DeviceInput {
  id: string;
  name: string;
  kind: string;
  networkId: string | null;
}
interface GatewayInput {
  id: string;
  name: string;
  networkId: string | null;
}
export interface NetworkInput {
  id: string;
  name: string;
}

export interface TopologyInputs {
  stream: StreamInput;
  devices: DeviceInput[];
  gateways: GatewayInput[];
  networks: NetworkInput[];
}

export type UnplacedNode = Omit<TopologyNode, 'indent'>;

const SOURCE_ID = 'source';

/** Lay out the stream's source and exposures. An exposure whose upstream is missing hangs off the source. */
export function layoutTopology({ stream, devices, gateways, networks }: TopologyInputs): Topology {
  const source = devices.find(device => device.id === stream.sourceDeviceId);
  const unplaced = stream.exposures.map(exposure => exposureNode(stream, exposure, gateways, source !== undefined));
  if (source) unplaced.unshift(sourceNode(source));
  return placeTopology(unplaced, networks);
}

/**
 * Place nodes in delivery order, each indented a step beneath the node that feeds it when they share a section, and
 * group them into sections by the network they're on. A node whose parent isn't among them isn't placed.
 */
export function placeTopology(unplaced: UnplacedNode[], networks: NetworkInput[]): Topology {
  const nodes: TopologyNode[] = [];
  const place = (parent: TopologyNode | undefined) => {
    for (const node of unplaced.filter(candidate => candidate.parentId === (parent?.id ?? null))) {
      const indent = parent && parent.networkId === node.networkId ? parent.indent + 1 : 0;
      const placed = { ...node, indent };
      nodes.push(placed);
      place(placed);
    }
  };
  place(undefined);

  return { nodes, sections: sectionsOf(nodes, networks) };
}

function sourceNode(source: DeviceInput): UnplacedNode {
  return {
    id: SOURCE_ID,
    subjectId: `device:${source.id}`,
    label: source.name,
    kind: source.kind === 'camera' ? 'camera' : 'server',
    networkId: source.networkId,
    parentId: null,
    recording: false,
    off: false
  };
}

function exposureNode(
  stream: StreamInput,
  exposure: ExposureInput,
  gateways: GatewayInput[],
  hasSource: boolean
): UnplacedNode {
  const gateway = gateways.find(candidate => candidate.id === exposure.gatewayId);
  const networkId = gateway?.networkId ?? null;
  const upstream = stream.exposures.find(candidate => candidate.id === exposure.upstreamExposureId);
  const fallback = hasSource ? SOURCE_ID : null;
  return {
    id: exposure.id,
    subjectId: `exposure:${exposure.id}`,
    label: gateway?.name ?? 'Unknown gateway',
    kind: networkId ? 'server' : 'cloud',
    networkId,
    parentId: upstream?.id ?? fallback,
    recording: stream.recorders.some(recorder => recorder.exposureId === exposure.id),
    off: false
  };
}

function sectionsOf(nodes: TopologyNode[], networks: NetworkInput[]): TopologySection[] {
  const sections: TopologySection[] = [];
  for (const node of nodes) {
    const existing = sections.find(section => section.networkId === node.networkId);
    if (existing) {
      existing.nodes.push(node);
      continue;
    }
    const network = networks.find(candidate => candidate.id === node.networkId);
    const label = node.networkId === null ? 'Internet' : (network?.name ?? 'Network');
    sections.push({ networkId: node.networkId, label, nodes: [node] });
  }
  return sections;
}

export const statusLabels = {
  ok: 'Healthy',
  unknown: 'No reports',
  degraded: 'Degraded',
  failing: 'Failing',
  affected: 'Affected upstream',
  idle: 'Idle',
  off: 'Off'
} satisfies Record<NodeStatus, string>;

/** A subject as the organisation's status lists it. */
type StatusSubject = Status['subjects'][number];

/**
 * Each subject's status as the organisation's status judges it, in the topology's words (`healthy` is `ok`), by
 * subject ID: `status`, with failures upstream spread along the signal's path; `own`, its own before them; and why.
 */
export interface SubjectStatuses {
  status: ReadonlyMap<string, NodeStatus>;
  own: ReadonlyMap<string, NodeStatus>;
  reasons: ReadonlyMap<string, readonly string[]>;
}

function nodeStatusOf(status: StatusSubject['status']): NodeStatus {
  return status === 'healthy' ? 'ok' : status;
}

/**
 * Each subject's status, from `organisations.status.get`: a `select` over the organisation's status query
 * (`organisationStatusQueryOptions`), so every view judges a subject as the overview does.
 */
export function subjectStatusesOf(status: Pick<Status, 'subjects'>): SubjectStatuses {
  const { subjects } = status;
  return {
    status: new Map(subjects.map(subject => [subject.subjectId, nodeStatusOf(subject.status)])),
    own: new Map(subjects.map(subject => [subject.subjectId, nodeStatusOf(subject.own)])),
    reasons: new Map(subjects.map(subject => [subject.subjectId, subject.reasons]))
  };
}

/** A subject's status, as `statuses` says it: unknown for one the organisation's status does not list. */
export function statusOfSubject(statuses: ReadonlyMap<string, NodeStatus>, subjectId: string): NodeStatus {
  return statuses.get(subjectId) ?? 'unknown';
}

/** Each node's status, by node ID: its subject's, as the organisation's status judges it. */
export function nodeStatusesOf(nodes: readonly TopologyNode[], statuses: SubjectStatuses): Map<string, NodeStatus> {
  return new Map(nodes.map(node => [node.id, statusOfSubject(statuses.status, node.subjectId)]));
}

const DOWN = {
  ok: false,
  unknown: false,
  degraded: false,
  failing: true,
  affected: true,
  idle: false,
  off: false
} satisfies Record<NodeStatus, boolean>;

const GOING_OUT = {
  ok: true,
  unknown: false,
  degraded: true,
  failing: false,
  affected: false,
  // Ready to, the moment something asks.
  idle: true,
  off: false
} satisfies Record<NodeStatus, boolean>;

export function isDown(status: NodeStatus): boolean {
  return DOWN[status];
}

export function isGoingOut(status: NodeStatus): boolean {
  return GOING_OUT[status];
}

/** A whole stream's or show's status: a failure upstream of a part is the whole's own failure. */
export type OverallStatus = Exclude<NodeStatus, 'affected'>;

const OVERALL_ORDER = ['degraded', 'ok', 'idle', 'off'] as const satisfies OverallStatus[];

/**
 * The status of a whole made of `statuses`, as the organisation's status sums a group up (`organisations.status.get`):
 * failing when any part is down; otherwise degraded when any is; otherwise ok when any is, whatever else is idle, off
 * or yet to report; otherwise idle, then off, and at last unknown, as a whole of no parts is.
 */
export function overallStatus(statuses: Iterable<NodeStatus>): OverallStatus {
  const parts = [...statuses];
  if (parts.some(isDown)) return 'failing';
  return OVERALL_ORDER.find(status => parts.includes(status)) ?? 'unknown';
}
