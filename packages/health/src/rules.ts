import {
  cameraMetrics,
  channelMetrics,
  forwardMetrics,
  machineMetrics,
  pathMetrics,
  previewMetrics,
  programMetrics,
  recorderMetrics,
  relayMetrics,
  uplinkMetrics,
  type MetricDefinition,
  type MetricSummary
} from '@conservationtv/reports';

// Every number a subject is judged by: the windows, how long an opinion holds and settles, and each check's metric and
// thresholds. The evaluators (evaluators.ts, exposure.ts) are written against this table, and so is anyone else's
// judging of the same reports: the agent judges what it is about to send by it (in Rust, from the JSON
// @conservationtv/schema emits of it), to know when something is news. Change a threshold here and both change.
//
// Each threshold is a `Band`: where a value turns degraded, and where unhealthy, either of which may be unset. Whether
// a band is a ceiling (worse above) or a floor (worse below) is the check's: a `share` and a `floor` are worse below,
// a `ceiling` worse above. A check judges the worst series of its metric over the window, and cites it.

/** Which of a summary's values a check judges. */
export type Statistic = keyof Omit<MetricSummary, 'count'>;

/** Where a value turns degraded, and where unhealthy. */
export interface Band {
  degraded?: number;
  unhealthy?: number;
}

/** A check of one metric against a band (checks.ts). */
export interface CheckRule {
  /**
   * `share`: how much of the window a boolean metric held, by its mean; `ceiling`: a metric that should stay low;
   * `floor`: one that should stay high.
   */
  kind: 'share' | 'ceiling' | 'floor';
  metric: MetricDefinition;
  /** Seconds back to judge. */
  over: number;
  /** Which of the window's values to judge: the mean, unless said. A share is always judged by its mean. */
  of?: Statistic;
  /**
   * Judge all of `over` even while the subject is recovering: for what should hold it down until it has left the
   * window, such as a reconnection.
   */
  whole?: boolean;
  band: Band;
}

/** A capacity's free share, from two metrics' last values: available memory of memory, free disk of disk. */
export interface FreeShareRule {
  label: string;
  free: MetricDefinition;
  total: MetricDefinition;
  /** Of the share free: a floor. */
  band: Band;
}

/** Seconds of reports a check judges: two of the slowest report intervals. */
const WINDOW = 120;

/** Held for all but a moment of the window: the band of most `share` checks. */
const HELD: Band = { unhealthy: 0.5, degraded: 0.99 };

/** Most of what was asked for passed on: the band of a ratio of what was sent to what there was to send. */
const PASSED_ON: Band = { unhealthy: 0.5, degraded: 0.9 };

const share = (metric: MetricDefinition, band: Band = HELD): CheckRule => ({
  kind: 'share',
  metric,
  over: WINDOW,
  band
});
const ceiling = (metric: MetricDefinition, band: Band, more: Partial<CheckRule> = {}): CheckRule => ({
  kind: 'ceiling',
  metric,
  over: WINDOW,
  band,
  ...more
});
const floor = (metric: MetricDefinition, band: Band): CheckRule => ({ kind: 'floor', metric, over: WINDOW, band });

export const HEALTH_RULES = {
  window: WINDOW,
  /**
   * Seconds an opinion holds without a report: four of the slowest report intervals, three minutes each, which is any
   * agent's while it has nothing new to say. This is the backstop: an agent that goes is known gone within a minute by
   * its organisation's controller, which ends its opinions then, and a subject an agent stops reporting about is
   * retired by its next report (the studio API's src/health).
   */
  ttl: 720,
  /**
   * Seconds a subject must have been well for to have recovered: three of an agent's reports. Judging a recovery over
   * the evaluators' whole window would keep a subject down for as long again as it was, however soon it came back.
   */
  recoveryWindow: 45,
  /** How many seconds a worse verdict, or a better one, must hold before the opinion takes it (`hysteresis`). */
  settle: { worsenAfter: 0, recoverAfter: 60 },

  /** An agent's machine: busy, or running out of memory or disk. */
  machine: {
    cpu: ceiling(machineMetrics.cpuUtilisation, { degraded: 85, unhealthy: 97 }),
    memory: {
      label: 'Memory',
      free: machineMetrics.memoryAvailable,
      total: machineMetrics.memoryTotal,
      band: { unhealthy: 0.03, degraded: 0.1 }
    } satisfies FreeShareRule,
    disk: {
      label: 'Disk',
      free: machineMetrics.diskFree,
      total: machineMetrics.diskTotal,
      band: { unhealthy: 0.03, degraded: 0.1 }
    } satisfies FreeShareRule
  },

  /** A camera, as an agent on its network probes it: whether it answers. */
  camera: { reachable: share(cameraMetrics.reachable) },

  /** An output's programme, and OBS's own health while it publishes it. */
  program: {
    ready: share(programMetrics.ready),
    /** Any of the window on the offline segment is degraded; all of it, and OBS isn't judged. */
    fallback: programMetrics.fallback,
    /** Frames a second, as shares of the output's own rate: a floor. */
    fps: { metric: programMetrics.fps, band: { degraded: 0.9, unhealthy: 0.5 } satisfies Band },
    renderSkipped: ceiling(programMetrics.renderSkipped, { degraded: 0.5, unhealthy: 5 }),
    outputSkipped: ceiling(programMetrics.outputSkipped, { degraded: 0.5, unhealthy: 5 }),
    congestion: ceiling(programMetrics.congestion, { degraded: 0.3, unhealthy: 0.8 }),
    // Any reconnection in the window is unhealthy, however brief: the programme dropped out for viewers. Judged by its
    // greatest sample, so one blip holds the programme unhealthy until it leaves the window, two minutes on, and then
    // for the minute recovery waits; moving to the offline segment doesn't end it sooner, since the blip happened. On
    // purpose: a reconnection is the outage itself, not a sign of one.
    reconnecting: ceiling(programMetrics.reconnecting, { unhealthy: 0 }, { of: 'max', whole: true })
  },

  /**
   * A part of an output that sends the programme on, a forward or a preview: of what the programme received
   * (`received`), the share it sent, a floor. Without the programme's own rate, whether it sent anything at all
   * (`anything`, a floor on its egress).
   */
  sendsProgramme: {
    received: programMetrics.ingestBitrate,
    band: PASSED_ON,
    anything: { unhealthy: 1 } satisfies Band
  },
  forward: { connected: share(forwardMetrics.connected), egress: forwardMetrics.egressBitrate },
  preview: { connected: share(previewMetrics.connected), egress: previewMetrics.egressBitrate },
  /** OBS records whenever the output has a recorder, so not recording is a failure. */
  recorder: { active: share(recorderMetrics.active) },
  /** The platform takes a while to notice a stream starting, so a worse verdict waits two minutes. */
  channel: { live: share(channelMetrics.live), worsenAfter: 120 },

  /** One of a stream's deliveries (exposure.ts). */
  exposure: {
    /** The least share of the window something must be asked for to be judged: a reader that only just arrived isn't. */
    minDemand: 0.25,
    /**
     * What the relay must send on of an exposure, on average over the window, for it to be watched: well above what
     * the agent covering it reads itself (its catalog and its publisher's reports, a few kilobits a second), and below
     * any picture or sound. Not `relay.viewers`, which counts the agent's own reading session too.
     */
    watchedBitrate: 16_000,
    /**
     * Ready for as much of the window as it was asked for, a floor; a path read only some of the time takes a moment
     * to start when a reader arrives, which one read throughout never has to (`degradedOnDemand`).
     */
    ready: { metric: pathMetrics.ready, band: HELD, degradedOnDemand: 0.8 },
    /** Received anything from its source: a floor on its mean. */
    ingest: { metric: pathMetrics.ingestBitrate, band: { unhealthy: 1 } satisfies Band },
    /** Damaged frames received: a ceiling on their mean. */
    frameErrors: { metric: pathMetrics.ingestFrameErrors, band: { degraded: 0, unhealthy: 5 } satisfies Band },
    /** Its publisher read what it received: a floor on the share. */
    publisher: { metric: pathMetrics.publisherEgressBitrate, band: PASSED_ON },
    /** The relay had it to give for the window: a floor on the share. */
    announced: { metric: relayMetrics.announced, band: HELD },
    /** Of what the relay had for viewers, what it skipped as they fell behind. */
    stale: ceiling(relayMetrics.staleShare, { degraded: 0.05 }),
    /** The uplink, by `@moq/hang`'s publisher thresholds: can it carry what is asked of it. */
    uplink: {
      rtt: ceiling(uplinkMetrics.rtt, { degraded: 300, unhealthy: 800 }),
      loss: ceiling(uplinkMetrics.loss, { degraded: 0.02, unhealthy: 0.1 }),
      headroom: floor(uplinkMetrics.headroom, { degraded: 1.5, unhealthy: 1 }),
      // Announced and watched, yet the publisher has stopped reporting: its link is below its media rate.
      reported: share(uplinkMetrics.reported, { degraded: 0.9, unhealthy: 0.5 })
    }
  }
} as const;
