import type { Camera, Device, Network, Stream } from '@conservationtv/studio-sdk';

import type { ListedGateway } from '@/components/gateways/gateways';

import {
  layoutTopology,
  nodeStatusesOf,
  overallStatus,
  type NodeStatus,
  type OverallStatus,
  type SubjectStatuses,
  type Topology
} from '@/components/streams/topology';

export type { ListedGateway };
export type StreamExposure = Stream['exposures'][number];
export type StreamRecorder = Stream['recorders'][number];

export interface StreamDetailInputs {
  stream: Stream;
  cameras: Camera[];
  devices: Device[];
  gateways: ListedGateway[];
  networks: Network[];
  /** Each subject's status, as the organisation's status judges it (`subjectStatusesOf`). */
  statuses: SubjectStatuses;
}

export interface Delivery {
  exposure: StreamExposure;
  gateway: ListedGateway | undefined;
  name: string;
  fedBy: string;
  /** The device pinned to publish it, by name; null when the system chooses. */
  publisher: string | null;
  status: NodeStatus;
  recorded: boolean;
}

export interface DeliverySection {
  networkId: string | null;
  label: string;
  deliveries: Delivery[];
}

/** The whole stream's status: how its worst part is doing, or why it isn't running. */
export interface Liveness {
  status: NodeStatus;
  label: string;
}

export interface StreamDetail {
  stream: Stream;
  topology: Topology;
  statuses: Map<string, NodeStatus>;
  liveness: Liveness;
  sections: DeliverySection[];
  source: Device | undefined;
  sourceCamera: Camera | undefined;
}

/**
 * The stream laid out, its nodes' statuses as the organisation's status judges them, and its exposures grouped as the
 * topology groups them.
 */
export function streamDetailOf({
  stream,
  cameras,
  devices,
  gateways,
  networks,
  statuses: judged
}: StreamDetailInputs): StreamDetail {
  const topology = layoutTopology({ stream, devices, gateways, networks });
  const statuses = nodeStatusesOf(topology.nodes, judged);
  const source = devices.find(device => device.id === stream.sourceDeviceId);
  const sourceCamera = cameras.find(camera => camera.id === stream.sourceDeviceId);
  const context: DeliveryContext = { stream, gateways, devices, statuses, source };
  const sections = topology.sections
    .map(section => ({
      networkId: section.networkId,
      label: section.label,
      deliveries: stream.exposures
        .filter(exposure => section.nodes.some(node => node.id === exposure.id))
        .map(exposure => deliveryOf(exposure, context))
    }))
    .filter(section => section.deliveries.length > 0);
  const liveness = livenessOf(stream, sourceCamera, [...statuses.values()]);
  return { stream, topology, statuses, liveness, sections, source, sourceCamera };
}

interface DeliveryContext {
  stream: Stream;
  gateways: ListedGateway[];
  devices: Device[];
  statuses: Map<string, NodeStatus>;
  source: Device | undefined;
}

function deliveryOf(
  exposure: StreamExposure,
  { stream, gateways, devices, statuses, source }: DeliveryContext
): Delivery {
  const gateway = gateways.find(candidate => candidate.id === exposure.gatewayId);
  return {
    exposure,
    gateway,
    name: gateway?.name ?? 'Unknown gateway',
    fedBy: fedByOf(stream, exposure, gateways, source),
    publisher: devices.find(device => device.id === exposure.publisherDeviceId)?.name ?? null,
    status: statuses.get(exposure.id) ?? 'unknown',
    recorded: stream.recorders.some(recorder => recorder.exposureId === exposure.id)
  };
}

function fedByOf(
  stream: Stream,
  exposure: StreamExposure,
  gateways: ListedGateway[],
  source: Device | undefined
): string {
  const upstream = stream.exposures.find(candidate => candidate.id === exposure.upstreamExposureId);
  if (upstream) return gateways.find(gateway => gateway.id === upstream.gatewayId)?.name ?? 'Unknown gateway';
  return source?.name ?? 'its publisher';
}

const streamLabels = {
  ok: 'Live',
  degraded: 'Live, degraded',
  unknown: 'No reports',
  failing: 'Failing',
  idle: 'Idle: nothing is asking for it',
  off: 'Switched off'
} satisfies Record<OverallStatus, string>;

function livenessOf(stream: Stream, camera: Camera | undefined, statuses: NodeStatus[]): Liveness {
  if (statuses.length === 0) return { status: 'unknown', label: 'Not set up' };
  const status = overallStatus(statuses);
  if (status === 'failing') return { status, label: streamLabels[status] };
  if (camera && camera.state !== 'enabled') return { status: 'unknown', label: `Camera ${camera.state}` };
  if (status === 'unknown' && stream.sourceDeviceId === null) return { status, label: 'No source' };
  return { status, label: streamLabels[status] };
}

export function upstreamChoices(stream: Stream, exposureId: string | undefined): StreamExposure[] {
  if (exposureId === undefined) return stream.exposures;
  const downstream = new Set([exposureId]);
  let grew = true;
  while (grew) {
    const joining = stream.exposures.filter(
      exposure =>
        !downstream.has(exposure.id) &&
        exposure.upstreamExposureId !== null &&
        downstream.has(exposure.upstreamExposureId)
    );
    for (const exposure of joining) downstream.add(exposure.id);
    grew = joining.length > 0;
  }
  return stream.exposures.filter(exposure => !downstream.has(exposure.id));
}

interface GatewayGroup {
  label: string;
  gateways: ListedGateway[];
}

/** The gateways by where they are: each network's, then the internet's. */
export function gatewayGroups(gateways: ListedGateway[], networks: Network[]): GatewayGroup[] {
  const onNetworks = networks.map(network => ({
    label: network.name,
    gateways: gateways.filter(gateway => gateway.networkId === network.id)
  }));
  const internet = { label: 'Internet', gateways: gateways.filter(gateway => gateway.networkId === null) };
  return [...onNetworks, internet].filter(group => group.gateways.length > 0);
}
