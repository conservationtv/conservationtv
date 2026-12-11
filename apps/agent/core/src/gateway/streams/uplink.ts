import { uplinkMetrics } from '@conservationtv/reports';
import { getLogger } from '@logtape/logtape';
import { Duration } from '@moq/clock';
import * as Hang from '@moq/hang';
import * as Json from '@moq/json';
import type * as Moq from '@moq/net';
import type { IntervalSamples } from '../../reporting/sampler.ts';

const logger = getLogger(['agent', 'mediamtx', 'uplink']);

// The uplink an exposure is published over, as its publisher measures it. A publisher that reports on itself (the moq
// CLI's `import --report`, a browser's `stats: true`) names a `stats.json` track in its catalog's `stats` section,
// written about once a second while someone reads it: per rendition what it sent and skipped, and its connection's
// round trip, send-rate estimate, loss and sent bytes. The agent reads it back through the relay on the connection that
// already follows the catalog (relay-check.ts), grades each report against the one before (`@moq/hang`'s
// `Health.publisher`), and reports what it found about the exposure (`uplinkMetrics`).
//
// A report sits below every media track, so a publisher whose link falls below its media rate sends none at all: while
// the catalog names a report, each sample says whether one arrived since the last (`uplink.reported`), and silence is
// itself the signal. A browser's report carries no loss or sent bytes, so it is graded on its round trip alone.

/** How long to wait before subscribing to the report again, after a subscription failed or ended. */
const RESUBSCRIBE_MS = 1_000;

/** What one graded report says of the uplink, each only when the reports could show it. */
export interface UplinkReading {
  /** Round trip, in milliseconds. */
  rtt?: number;
  /** Bytes lost per byte sent since the report before. */
  loss?: number;
  /** The send-rate estimate over the bitrate sent since the report before. */
  headroom?: number;
  /** Of the renditions, the largest share of frames skipped before sending since the report before. */
  skipped?: number;
}

/** The inputs a connection's evidence carries that the uplink is judged by. */
const TRANSPORT_INPUTS = ['rtt', 'loss', 'headroom'] as const satisfies Hang.Health.Input[];

/** The value `evidence` gives `input`, where it could be shown. */
function valueOf(evidence: Hang.Health.Evidence[], input: Hang.Health.Input): number | undefined {
  return evidence.find(each => each.input === input)?.value;
}

/** What `health`, a graded publisher report, says of the uplink: of its renditions, the one skipping most. */
export function readingOf(health: Hang.Health.Health): UplinkReading {
  const reading: UplinkReading = {};
  for (const input of TRANSPORT_INPUTS) {
    const value = valueOf(health.transport.evidence, input);
    if (value !== undefined) reading[input] = value;
  }
  const skipped = Object.values(health.renditions)
    .map(rendition => valueOf(rendition.evidence, 'skipped'))
    .filter(value => value !== undefined);
  if (skipped.length > 0) reading.skipped = Math.max(...skipped);
  return reading;
}

/** A report graded: its health, and the report itself, to grade the next against. */
export interface Graded {
  health: Hang.Health.Health;
  report: Hang.Health.Report<Hang.Stats.Snapshot>;
}

/** Grades `snapshot`, read from the broadcast at `path`, against the report before it, if any. */
export function grade(
  path: Moq.Path.Valid,
  snapshot: Hang.Stats.Snapshot,
  previous: Hang.Health.Report<Hang.Stats.Snapshot> | undefined
): Graded {
  const report = { observer: { path }, snapshot };
  // Read as it arrives: the interval between two reports is their uptimes', not their arrival times'.
  const sample = { current: report, interval: Duration.ZERO, age: Duration.ZERO };
  const health = Hang.Health.publisher(previous === undefined ? sample : Hang.Health.withUptime(sample, previous));
  return { health, report };
}

/** Each of a reading's values, which `uplinkMetrics` names the same. */
const READING_INPUTS = ['rtt', 'loss', 'headroom', 'skipped'] as const satisfies (keyof UplinkReading)[];

/** One broadcast's reports since the last sample, and whether its catalog names a report at all. */
export class UplinkSamples {
  /** Whether the catalog names a report now: only then is its silence a finding. */
  named = false;
  private reports = 0;
  private readings: UplinkReading[] = [];

  /** A report arrived and was graded. */
  record(health: Hang.Health.Health): void {
    this.reports += 1;
    this.readings.push(readingOf(health));
  }

  /** Add what came in since the last sample to `key`'s series in `samples`, and start over. */
  sampleInto(samples: IntervalSamples, key: string): void {
    if (this.named) samples.add(key, uplinkMetrics.reported, this.reports > 0 ? 1 : 0);
    for (const reading of this.readings) {
      for (const input of READING_INPUTS) {
        const value = reading[input];
        if (value !== undefined) samples.add(key, uplinkMetrics[input], value);
      }
    }
    this.clear();
  }

  /** Forget what came in since the last sample, as when the broadcast it was of has gone. */
  clear(): void {
    this.reports = 0;
    this.readings = [];
  }
}

/**
 * Follows the report the catalog names, `track` on `broadcast`, until the effect closes, grading each against the one
 * before into `into`. A subscription that fails or ends is made again after `RESUBSCRIBE_MS`, its first report graded
 * afresh.
 */
export function followReport(
  effect: Moq.Signals.Effect,
  broadcast: Moq.Broadcast.Consumer,
  track: string,
  into: UplinkSamples
): void {
  effect.spawn(async () => {
    for (;;) {
      await readReports(effect, broadcast, track, into);
      const waited = await effect.race([new Promise<true>(resolve => setTimeout(() => resolve(true), RESUBSCRIBE_MS))]);
      if (waited === undefined) return;
    }
  });
}

/** Reads one subscription to a broadcast's report, grading each against the one before, until it fails or ends. */
async function readReports(
  following: Moq.Signals.Effect,
  broadcast: Moq.Broadcast.Consumer,
  track: string,
  into: UplinkSamples
): Promise<void> {
  const reports = new Json.Snapshot.Consumer({ track: broadcast.track(track), schema: Hang.Stats.SnapshotSchema });
  let previous: Hang.Health.Report<Hang.Stats.Snapshot> | undefined = undefined;
  try {
    for (let state = await following.race([reports.next()]); state; state = await following.race([reports.next()])) {
      const graded = grade(broadcast.path, state.value, previous);
      into.record(graded.health);
      previous = graded.report;
    }
  } catch (error) {
    logger.debug('A report subscription ended: {error}', { error });
  } finally {
    reports.close();
  }
}
