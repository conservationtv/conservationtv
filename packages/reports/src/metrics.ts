import { z } from 'zod';

// Metrics as reporters send them and readers chart them. A series is a metric's name, unit and dimensions about a
// subject, from one reporter; each point in it is a summary of the samples taken over an interval. The studio API stores
// any metric a reporter names: the catalogue below is what the agent ships, so the agent, and whatever shows its
// metrics, agree on each one's name and unit.

/** Metric dimensions, such as a load average's window or a measurement point. */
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
  // A mean can land a rounding error outside its samples, which the summary's rule refuses.
  const avg = Math.min(max, Math.max(min, total / count));
  return { min, max, avg, last, count };
}

/**
 * Summaries of one series over intervals that follow each other, in order, as one summary of them all: the least and
 * greatest of any, the mean weighted by samples, the last's last value, and every sample counted. Throws when there are
 * none.
 */
export function mergeSummaries(summaries: MetricSummary[]): MetricSummary {
  const final = summaries.at(-1);
  if (final === undefined) throw new Error('No summaries to merge');
  const count = summaries.reduce((sum, summary) => sum + summary.count, 0);
  const total = summaries.reduce((sum, summary) => sum + summary.avg * summary.count, 0);
  const min = Math.min(...summaries.map(summary => summary.min));
  const max = Math.max(...summaries.map(summary => summary.max));
  // As in `summarise`: a mean can land a rounding error outside its samples.
  const avg = Math.min(max, Math.max(min, total / count));
  return { min, max, avg, last: final.last, count };
}

/** A metric a reporter ships: the name and unit its series are stored under, and what to call it. */
export interface MetricDefinition {
  name: string;
  unit: string;
  label: string;
}

/**
 * A MediaMTX path's metrics, summarised from reads every few seconds. About the exposure the path delivers, or about
 * the agent's device with the `path` as a dimension when the agent's spec names no paths. Agents from before an
 * exposure was one path name its path by a `rendition` dimension.
 */
export const pathMetrics = {
  /** 1 while the path is ready, else 0: a summary's mean is the share of its interval the path was ready. */
  ready: { name: 'path.ready', unit: 'boolean', label: 'Ready' },
  readers: { name: 'path.readers', unit: 'readers', label: 'Readers' },
  /**
   * 1 while anything reads the path, else 0: a summary's mean is the share of its interval the path was asked for. A
   * path is pulled from its source only while it is read, so this is what its being ready is judged against.
   */
  read: { name: 'path.read', unit: 'boolean', label: 'Read' },
  ingestBitrate: { name: 'path.ingest.bitrate', unit: 'bits/s', label: 'Ingest bitrate' },
  /** What the path sends to readers on the network: every reader but the agent's own MoQ publishers. */
  lanEgressBitrate: { name: 'path.egress.lan.bitrate', unit: 'bits/s', label: 'LAN egress bitrate' },
  /**
   * What the path hands the agent's MoQ publishers, reading it over loopback for a relay. They read all of it for as
   * long as they run, so this is not what reaches the relay: that is `relay.ingest.bitrate`.
   */
  publisherEgressBitrate: { name: 'path.egress.publisher.bitrate', unit: 'bits/s', label: 'Publisher egress bitrate' },
  ingestFrameErrors: { name: 'path.ingest.frame_errors', unit: 'frames/s', label: 'Ingest frame errors' }
} as const satisfies Record<string, MetricDefinition>;

/**
 * What a MoQ relay carries of an exposure the agent publishes there, as the relay counts it in the traffic stats it
 * publishes: about the exposure, summed over its broadcasts and the relay's nodes. And whether the relay has it at all
 * (`announced`), as the agent finds reading it back.
 */
export const relayMetrics = {
  /** What the relay received of the exposure: what actually left the agent for the internet. */
  ingestBitrate: { name: 'relay.ingest.bitrate', unit: 'bits/s', label: 'Relay ingest bitrate' },
  /** What the relay sent on to the exposure's viewers. */
  egressBitrate: { name: 'relay.egress.bitrate', unit: 'bits/s', label: 'Relay egress bitrate' },
  /** Sessions watching the exposure: of its broadcasts, the most watched. */
  viewers: { name: 'relay.viewers', unit: 'sessions', label: 'Relay viewers' },
  /**
   * 1 while the relay has the exposure to give, else 0: its broadcast is announced there, and the agent has read its
   * catalog back through the relay. Agents from before an exposure was one broadcast name it by a `rendition`
   * dimension. A relay asks a publisher
   * only for what viewers take, so what it receives says how much is watched, not whether it works; this says whether
   * a viewer who asked would be served, whether or not anyone is.
   */
  announced: { name: 'relay.announced', unit: 'boolean', label: 'On the relay' },
  /**
   * Of the frames the relay had for the exposure's viewers, the share it skipped because they could not take them in
   * time (moq-relay 0.22's `stale` egress counters): `Δstale.frames / (Δframes + Δstale.frames)`. Only while the relay
   * had any to send.
   */
  staleShare: { name: 'relay.stale.share', unit: 'share', label: 'Skipped for slow viewers' }
} as const satisfies Record<string, MetricDefinition>;

/**
 * The uplink an exposure is published over, as its publisher measures it: its report (the `stats.json` track its
 * catalog names: `moq import --report`, or a browser's `stats: true`), read back through the relay by the agent
 * covering the exposure and graded each against the one before (`@moq/hang`'s `Health.publisher`). About the exposure.
 * Only while the catalog names a report; a browser's carries no loss or sent bytes, so only its round trip.
 */
export const uplinkMetrics = {
  rtt: { name: 'uplink.rtt', unit: 'ms', label: 'Uplink round trip' },
  /** Bytes lost per byte the publisher's connection sent. */
  loss: { name: 'uplink.loss', unit: 'share', label: 'Uplink loss' },
  /** The rate the connection could send over the rate it does: below 1, the stream does not fit. */
  headroom: { name: 'uplink.headroom', unit: 'ratio', label: 'Uplink headroom' },
  /** Frames the publisher skipped before sending, of those it sent or skipped, over its renditions. */
  skipped: { name: 'uplink.skipped', unit: 'share', label: 'Frames skipped' },
  /**
   * 1 while a report arrived in the sample, else 0, while the catalog names one. A report sits below every media track,
   * so a publisher whose link falls below its media rate stops reporting at all: silence is itself the signal.
   */
  reported: { name: 'uplink.reported', unit: 'boolean', label: 'Publisher reporting' }
} as const satisfies Record<string, MetricDefinition>;

/** The machine an agent runs on, and the agent itself, about the agent's device: one sample each per interval. */
export const machineMetrics = {
  cpuCount: { name: 'machine.cpu.count', unit: 'cores', label: 'CPU cores' },
  /** Busy time across every core since the previous sample. */
  cpuUtilisation: { name: 'machine.cpu.utilisation', unit: 'percent', label: 'CPU utilisation' },
  /** The kernel's load average, with its `window` as a dimension. */
  load: { name: 'machine.load', unit: 'processes', label: 'Load average' },
  memoryTotal: { name: 'machine.memory.total', unit: 'bytes', label: 'Memory' },
  /**
   * What the machine can give programs without swapping, counting the cache it would drop for them, as its OS judges
   * it: not the memory unused outright, which macOS keeps near nothing.
   */
  memoryAvailable: { name: 'machine.memory.available', unit: 'bytes', label: 'Available memory' },
  uptime: { name: 'machine.uptime', unit: 'seconds', label: 'Uptime' },
  /** The filesystem the agent's working directory is on. */
  diskTotal: { name: 'machine.disk.total', unit: 'bytes', label: 'Disk' },
  diskFree: { name: 'machine.disk.free', unit: 'bytes', label: 'Free disk' },
  agentMemory: { name: 'agent.memory.rss', unit: 'bytes', label: 'Connector memory' },
  /**
   * The machine's clock against the time servers it follows, as its time service says (`chronyc tracking`, `w32tm
   * /stripchart`): positive when the machine's is ahead. Only where one is installed and answers.
   */
  clockOffset: { name: 'machine.clock.offset', unit: 'ms', label: 'Machine clock offset' }
} as const satisfies Record<string, MetricDefinition>;

/**
 * A camera as an agent on its network reaches it, about the camera's device: a probe of its RTSP server every few
 * seconds, whether or not anything reads its streams, since a camera is otherwise only pulled from while it is read.
 */
export const cameraMetrics = {
  /** 1 when the camera answered the probe with a stream description, else 0. */
  reachable: { name: 'camera.reachable', unit: 'boolean', label: 'Reachable' },
  /** How long the camera took to answer; only when it did. */
  probeDuration: { name: 'camera.probe.duration', unit: 'seconds', label: 'Probe time' },
  /**
   * The camera's clock against the agent's, from an RTCP sender report read off one of its streams, its NTP time
   * against the agent's clock as it arrived: positive when the camera's is ahead. Only when the camera sent one in
   * time, and checked less often than it is probed.
   */
  clockOffset: { name: 'camera.clock.offset', unit: 'ms', label: 'Camera clock offset' }
} as const satisfies Record<string, MetricDefinition>;

/**
 * An output's programme as its agent sends it, about `program:<outputId>`: the program MediaMTX's `show/program`,
 * which OBS streams to, and OBS itself, as obs-websocket reports it. Summarised from reads every few seconds.
 */
export const programMetrics = {
  /** 1 while `show/program` is ready, else 0. Always available, so ready while the offline segment plays too. */
  ready: { name: 'program.ready', unit: 'boolean', label: 'Ready' },
  /** What `show/program` receives: OBS's stream, or the offline segment while OBS isn't publishing. */
  ingestBitrate: { name: 'program.ingest.bitrate', unit: 'bits/s', label: 'Ingest bitrate' },
  /** 1 while the offline segment plays because OBS isn't publishing, else 0. */
  fallback: { name: 'program.fallback', unit: 'boolean', label: 'On the offline segment' },
  /** The frames a second OBS renders (`GetStats`). */
  fps: { name: 'obs.fps', unit: 'frames/s', label: 'OBS frame rate' },
  /** Frames OBS skipped rendering, as it lagged (`GetStats`). */
  renderSkipped: { name: 'obs.render.skipped', unit: 'frames/s', label: 'Frames skipped rendering' },
  /** Frames OBS skipped encoding, as the encoder lagged (`GetStats`). */
  outputSkipped: { name: 'obs.output.skipped', unit: 'frames/s', label: 'Frames skipped encoding' },
  /** How congested OBS's stream to the program MediaMTX is, from 0 to 1 (`GetStreamStatus`). */
  congestion: { name: 'obs.output.congestion', unit: 'ratio', label: 'Stream congestion' },
  /** 1 while OBS's stream is reconnecting to the program MediaMTX, else 0 (`GetStreamStatus`). */
  reconnecting: { name: 'obs.output.reconnecting', unit: 'boolean', label: 'Reconnecting' }
} as const satisfies Record<string, MetricDefinition>;

/** An output's forward to a channel, about `forward:<forwardId>`: the program MediaMTX's forward of `show/program`. */
export const forwardMetrics = {
  /** What the forward is sent of `show/program`. */
  egressBitrate: { name: 'forward.egress.bitrate', unit: 'bits/s', label: 'Egress bitrate' },
  /** 1 while the forward is connected to the channel's ingest and sending, else 0. */
  connected: { name: 'forward.connected', unit: 'boolean', label: 'Connected' }
} as const satisfies Record<string, MetricDefinition>;

/** An output's preview, about `preview:<previewId>`: what its publisher reads of `show/program` to publish. */
export const previewMetrics = {
  /** What the preview's publisher is sent of `show/program`. */
  egressBitrate: { name: 'preview.egress.bitrate', unit: 'bits/s', label: 'Egress bitrate' },
  /** 1 while the preview's publisher is reading `show/program` to publish it, else 0. */
  connected: { name: 'preview.connected', unit: 'boolean', label: 'Connected' }
} as const satisfies Record<string, MetricDefinition>;

/** An output's recorder, about `recorder:<recorderId>`: OBS recording the program, as `GetRecordStatus` reports it. */
export const recorderMetrics = {
  /** 1 while OBS records, else 0. */
  active: { name: 'recorder.active', unit: 'boolean', label: 'Recording' },
  /** The size of the recording OBS is making, so far. */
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
  /** How long the channel has been live, by the platform's start time; only while it is live. */
  uptime: { name: 'channel.uptime', unit: 'seconds', label: 'Live for' }
} as const satisfies Record<string, MetricDefinition>;
