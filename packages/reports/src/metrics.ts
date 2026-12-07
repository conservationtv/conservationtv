import { z } from 'zod';

export const MetricDimensionsSchema = z.record(z.string().min(1).max(60), z.string().max(200));
export type MetricDimensions = z.output<typeof MetricDimensionsSchema>;

/** What a reporter saw of a metric over an interval: `count` samples, their least, greatest, mean and last values. */
export const MetricSummarySchema = z
  .strictObject({
    min: z.number(),
    max: z.number(),
    avg: z.number(),
    last: z.number(),
    count: z.number().int().min(1)
  })
  .refine(
    ({ min, max, avg, last }) => min <= avg && avg <= max && min <= last && last <= max,
    'A summary’s mean and last value are between its least and greatest.'
  );
export type MetricSummary = z.output<typeof MetricSummarySchema>;

/** Samples taken over an interval, in order, as a summary. Throws when there are none. */
export function summarise(samples: number[]): MetricSummary {
  const count = samples.length;
  if (count === 0) throw new Error('No samples to summarise');
  const total = samples.reduce((sum, sample) => sum + sample, 0);
  const min = Math.min(...samples);
  const max = Math.max(...samples);
  const last = samples[count - 1]!;
  const avg = Math.min(max, Math.max(min, total / count));
  return { min, max, avg, last, count };
}

export interface MetricDefinition {
  name: string;
  unit: string;
  label: string;
}

export const pathMetrics = {
  ready: { name: 'path.ready', unit: 'boolean', label: 'Ready' },
  readers: { name: 'path.readers', unit: 'readers', label: 'Readers' },
  read: { name: 'path.read', unit: 'boolean', label: 'Read' },
  ingestBitrate: { name: 'path.ingest.bitrate', unit: 'bits/s', label: 'Ingest bitrate' },
  lanEgressBitrate: { name: 'path.egress.lan.bitrate', unit: 'bits/s', label: 'LAN egress bitrate' },
  publisherEgressBitrate: { name: 'path.egress.publisher.bitrate', unit: 'bits/s', label: 'Publisher egress bitrate' },
  ingestFrameErrors: { name: 'path.ingest.frame_errors', unit: 'frames/s', label: 'Ingest frame errors' }
} as const satisfies Record<string, MetricDefinition>;

export const relayMetrics = {
  ingestBitrate: { name: 'relay.ingest.bitrate', unit: 'bits/s', label: 'Relay ingest bitrate' },
  egressBitrate: { name: 'relay.egress.bitrate', unit: 'bits/s', label: 'Relay egress bitrate' },
  viewers: { name: 'relay.viewers', unit: 'sessions', label: 'Relay viewers' },
  announced: { name: 'relay.announced', unit: 'boolean', label: 'On the relay' }
} as const satisfies Record<string, MetricDefinition>;

export const machineMetrics = {
  cpuCount: { name: 'machine.cpu.count', unit: 'cores', label: 'CPU cores' },
  cpuUtilisation: { name: 'machine.cpu.utilisation', unit: 'percent', label: 'CPU utilisation' },
  load: { name: 'machine.load', unit: 'processes', label: 'Load average' },
  memoryTotal: { name: 'machine.memory.total', unit: 'bytes', label: 'Memory' },
  /**
   * What the machine can give programs without swapping, counting the cache it would drop for them, as its OS judges
   * it: not the memory unused outright, which macOS keeps near nothing.
   */
  memoryAvailable: { name: 'machine.memory.available', unit: 'bytes', label: 'Available memory' },
  uptime: { name: 'machine.uptime', unit: 'seconds', label: 'Uptime' },
  diskTotal: { name: 'machine.disk.total', unit: 'bytes', label: 'Disk' },
  diskFree: { name: 'machine.disk.free', unit: 'bytes', label: 'Free disk' },
  agentMemory: { name: 'agent.memory.rss', unit: 'bytes', label: 'Agent memory' }
} as const satisfies Record<string, MetricDefinition>;

/**
 * A camera as an agent on its network reaches it, about the camera's device: a probe of its RTSP server every few
 * seconds, whether or not anything reads its streams, since a camera is otherwise only pulled from while it is read.
 */
export const cameraMetrics = {
  reachable: { name: 'camera.reachable', unit: 'boolean', label: 'Reachable' },
  probeDuration: { name: 'camera.probe.duration', unit: 'seconds', label: 'Probe time' }
} as const satisfies Record<string, MetricDefinition>;

export const programMetrics = {
  ready: { name: 'program.ready', unit: 'boolean', label: 'Ready' },
  ingestBitrate: { name: 'program.ingest.bitrate', unit: 'bits/s', label: 'Ingest bitrate' },
  fallback: { name: 'program.fallback', unit: 'boolean', label: 'On the offline segment' },
  fps: { name: 'obs.fps', unit: 'frames/s', label: 'OBS frame rate' },
  renderSkipped: { name: 'obs.render.skipped', unit: 'frames/s', label: 'Frames skipped rendering' },
  outputSkipped: { name: 'obs.output.skipped', unit: 'frames/s', label: 'Frames skipped encoding' },
  congestion: { name: 'obs.output.congestion', unit: 'ratio', label: 'Stream congestion' },
  reconnecting: { name: 'obs.output.reconnecting', unit: 'boolean', label: 'Reconnecting' }
} as const satisfies Record<string, MetricDefinition>;

export const forwardMetrics = {
  egressBitrate: { name: 'forward.egress.bitrate', unit: 'bits/s', label: 'Egress bitrate' },
  connected: { name: 'forward.connected', unit: 'boolean', label: 'Connected' }
} as const satisfies Record<string, MetricDefinition>;

export const previewMetrics = {
  egressBitrate: { name: 'preview.egress.bitrate', unit: 'bits/s', label: 'Egress bitrate' },
  connected: { name: 'preview.connected', unit: 'boolean', label: 'Connected' }
} as const satisfies Record<string, MetricDefinition>;

export const recorderMetrics = {
  active: { name: 'recorder.active', unit: 'boolean', label: 'Recording' },
  bytes: { name: 'recorder.bytes', unit: 'bytes', label: 'Recorded' }
} as const satisfies Record<string, MetricDefinition>;

/**
 * A channel a show goes out to, about `channel:<channelId>`: what its platform says of it, as the show's output reads it
 * (`organisations.channels.stats.get`) every few seconds. Twitch only, so far: an RTMP destination says nothing.
 */
export const channelMetrics = {
  /** 1 while the platform says the channel is live, else 0. */
  live: { name: 'channel.live', unit: 'boolean', label: 'Live' },
  /** How many watch the channel, as the platform counts them; 0 while it is offline. */
  viewers: { name: 'channel.viewers', unit: 'viewers', label: 'Viewers' },
  uptime: { name: 'channel.uptime', unit: 'seconds', label: 'Live for' }
} as const satisfies Record<string, MetricDefinition>;
