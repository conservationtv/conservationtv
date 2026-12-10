import { uplinkMetrics } from '@conservationtv/reports';
import * as Hang from '@moq/hang';
import * as Json from '@moq/json';
import * as Moq from '@moq/net';
import { describe, expect, it } from 'vitest';
import { type Announced, followCatalog } from '../src/gateway/streams/relay-check.ts';
import { followReport, grade, readingOf, UplinkSamples } from '../src/gateway/streams/uplink.ts';
import { IntervalSamples } from '../src/reporting/sampler.ts';

// The uplink as a publisher reports it (`moq import --report`, a browser's `stats: true`): its `stats.json` reports,
// each graded against the one before by `@moq/hang`'s `Health.publisher`, sampled into the exposure's `uplink.*` series.

const PATH = Moq.Path.from('org-a/d1/live.hang');
const KEY = 'exposure-1';

/** A publisher's report, as the moq CLI writes it: `uptime` and `rtt` in milliseconds, `rate` in bits a second. */
function report(at: number, sentBytes: number, lostBytes: number, frames: number, skipped: number) {
  return Hang.Stats.SnapshotSchema.parse({
    transport: { uptime: at, rtt: 120, rate: 8_000_000, sentBytes, lostBytes },
    renditions: { 'video/720p': { frames, bytes: sentBytes, skipped }, 'audio/source': { frames: at / 20 } }
  });
}

/** Each `uplink.*` metric's samples in `samples`' series `KEY`, by name. */
function sampled(samples: IntervalSamples): Record<string, number[]> {
  return Object.fromEntries(
    Object.values(uplinkMetrics).map(metric => [metric.name, [...samples.values(KEY, metric)]])
  );
}

describe('a graded report', () => {
  it('gives the round trip alone for the first report, with nothing before it to count from', () => {
    const { health } = grade(PATH, report(1_000, 0, 0, 0, 0), undefined);
    expect(readingOf(health)).toEqual({ rtt: 120 });
  });

  it("gives loss, headroom and the worst rendition's skipped share against the report before", () => {
    const first = grade(PATH, report(1_000, 0, 0, 0, 0), undefined);
    // A second later: 1 MB sent (8 Mb/s, the rate the connection estimates, so a headroom of 1), 2% of it lost, and
    // of the picture's 30 frames, 3 skipped.
    const { health } = grade(PATH, report(2_000, 1_000_000, 20_000, 27, 3), first.report);
    const reading = readingOf(health);
    expect(reading.rtt).toBe(120);
    expect(reading.loss).toBeCloseTo(0.02);
    expect(reading.headroom).toBeCloseTo(1);
    expect(reading.skipped).toBeCloseTo(0.1);
  });

  it('starts over when the publisher restarted, its counters going back', () => {
    const before = grade(PATH, report(60_000, 50_000_000, 0, 1_800, 0), undefined);
    const { health } = grade(PATH, report(1_000, 1_000_000, 0, 30, 0), before.report);
    expect(health.reset).toBe('decrease');
    expect(readingOf(health)).toEqual({ rtt: 120 });
  });
});

describe("an exposure's uplink samples", () => {
  it('says whether a report came in each sample, but only while the catalog names one', () => {
    const uplink = new UplinkSamples();
    const samples = new IntervalSamples();
    // Nothing named: an older publisher's silence says nothing.
    uplink.sampleInto(samples, KEY);
    expect(sampled(samples)[uplinkMetrics.reported.name]).toEqual([]);

    uplink.named = true;
    uplink.sampleInto(samples, KEY);
    const first = grade(PATH, report(1_000, 0, 0, 0, 0), undefined);
    uplink.record(first.health);
    uplink.record(grade(PATH, report(2_000, 1_000_000, 20_000, 27, 3), first.report).health);
    uplink.sampleInto(samples, KEY);

    const series = sampled(samples);
    // Silent while named, then reporting.
    expect(series[uplinkMetrics.reported.name]).toEqual([0, 1]);
    expect(series[uplinkMetrics.rtt.name]).toEqual([120, 120]);
    expect(series[uplinkMetrics.loss.name]).toHaveLength(1);
    expect(series[uplinkMetrics.headroom.name]).toHaveLength(1);
    expect(series[uplinkMetrics.skipped.name]).toHaveLength(1);

    // Each sample starts over.
    uplink.sampleInto(samples, KEY);
    expect(sampled(samples)[uplinkMetrics.reported.name]).toEqual([0, 1, 0]);
    expect(sampled(samples)[uplinkMetrics.rtt.name]).toHaveLength(2);
  });
});

describe('following a report', () => {
  it('reads and grades what a publisher writes on its report track', async () => {
    const broadcast = new Moq.Broadcast.Producer();
    const writer = new Hang.Report.Writer(broadcast, Hang.Stats.TRACK, Hang.Stats.SnapshotSchema);
    const uplink = new UplinkSamples();
    const effect = new Moq.Signals.Effect();
    followReport(effect, broadcast.consume(), Hang.Stats.TRACK, uplink);
    try {
      // The writer writes only once someone subscribes: write a report a tick until two have been graded.
      const samples = new IntervalSamples();
      for (let at = 1_000; at <= 50_000 && samples.values(KEY, uplinkMetrics.loss).length === 0; at += 1_000) {
        writer.update({
          transport: { uptime: at, rtt: 900, rate: 4_000_000, sentBytes: at * 1_000, lostBytes: 0 },
          renditions: { 'video/720p': { frames: at / 40, bytes: at * 1_000 } }
        });
        await new Promise(resolve => setTimeout(resolve, 10));
        uplink.sampleInto(samples, KEY);
      }
      // 1 MB a second sent (8 Mb/s) against an estimate of 4 Mb/s: the stream does not fit.
      const headroom = samples.values(KEY, uplinkMetrics.headroom);
      expect(headroom.at(-1)).toBeCloseTo(0.5);
      expect(samples.values(KEY, uplinkMetrics.rtt).at(-1)).toBe(900);
      expect(samples.values(KEY, uplinkMetrics.loss).at(-1)).toBe(0);
    } finally {
      effect.close();
      writer.finish();
      broadcast.close();
    }
  });
});

describe("the relay check's catalog", () => {
  it('follows the report the catalog names, beside whether the broadcast is there', async () => {
    const origin = new Moq.Origin.Producer();
    const route = origin.route(PATH);
    const catalogTrack = route.broadcast.createTrack('catalog.json');
    if (catalogTrack === undefined) throw new Error('no catalog track');
    const catalog = new Json.Snapshot.Producer({ track: catalogTrack });
    const writer = new Hang.Report.Writer(route.broadcast, Hang.Stats.TRACK, Hang.Stats.SnapshotSchema);
    const announced: Announced = { there: false };
    const uplink = new UplinkSamples();
    const effect = new Moq.Signals.Effect();
    followCatalog(effect, origin, PATH, announced, uplink);
    try {
      const samples = new IntervalSamples();
      // A catalog without a report: there, but nothing to say of its uplink.
      catalog.update({ video: {} }, Moq.Time.Timestamp.unscaled(0n));
      await until(() => announced.there);
      expect(uplink.named).toBe(false);

      // Once it names one, its reports are followed, and its silence counts.
      catalog.update({ video: {}, stats: { track: Hang.Stats.TRACK } }, Moq.Time.Timestamp.unscaled(1n));
      await until(() => uplink.named);
      for (let at = 1_000; samples.values(KEY, uplinkMetrics.rtt).length === 0 && at < 50_000; at += 1_000) {
        writer.update({ transport: { uptime: at, rtt: 300 } });
        await new Promise(resolve => setTimeout(resolve, 10));
        uplink.sampleInto(samples, KEY);
      }
      expect(samples.values(KEY, uplinkMetrics.rtt).at(-1)).toBe(300);
      expect(samples.values(KEY, uplinkMetrics.reported)).toContain(1);

      // Gone from the relay: neither there nor named.
      route.close();
      await until(() => !announced.there);
      expect(uplink.named).toBe(false);
    } finally {
      effect.close();
      origin.close();
    }
  });
});

/** Waits for `condition`, for a couple of seconds at most. */
async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited > 2_000) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
