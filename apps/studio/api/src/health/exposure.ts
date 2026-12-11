import {
  formatMetric,
  formatShare,
  type MetricDefinition,
  pathMetrics,
  relayMetrics,
  uplinkMetrics
} from '@conservationtv/reports';
import { and, eq } from 'drizzle-orm';
import { cameras, exposures, streams } from '../db/schema.ts';
import { useDB } from '../db/transaction.ts';
import { ceiling, evidenceOf, floor, period, share as shareCheck } from './checks.ts';
import {
  type Check,
  type EvaluationInput,
  inactive,
  type Subject,
  unknownFinding,
  type Verdict,
  verdictOf,
  windowOf
} from './evaluator.ts';
import { FINDINGS_LOCALE, type Finding, type Health, isWorse } from './health.ts';
import type { Reading } from './metrics.ts';

// An exposure's opinion: one of a stream's deliveries, from the agent whose MediaMTX serves its path, or the agent that
// covers it on a relay: the one that publishes it there, or, for one no agent publishes (a browser publishing straight
// to the relay), the one the configuration picks to cover it (the plan's `observer` (src/plan/plan.ts), src/configuration/plan/
// helpers.ts), which watches it there. Neither is judged by what flows, since both only carry what is asked for:
// MediaMTX pulls a path from its camera only while it is read, and a relay asks a publisher only for what viewers take,
// so a relay that received little of an exposure says only that little was watched. So each is judged by what says
// whether it would deliver:
//
//   a path      for the share of the window it was asked for: all of it when a publisher is planned to read it (so a
//               publisher that died is a failure, not a path gone idle), otherwise while it had readers. Then whether
//               it was ready for that share, received anything, cleanly, and whether its publisher read what it
//               received;
//   the relay   by whether it has the exposure to give: its broadcast announced there, and its catalog read back
//               through the relay by the agent covering it, whether it publishes it or only watches it. That holds
//               whether or not anyone watches, so a published exposure is never idle. For one the agent only watches,
//               being announced is the only sign anyone is publishing it at all. How much the relay carries, and for
//               how many, is charted, not judged: it is how much is watched. But of what it had for viewers, the
//               share it skipped because they could not take it in time is judged: viewers falling behind;
//   the uplink  by what its publisher reports of it (the agent reads the report the catalog names back through the
//               relay): its round trip, loss, and headroom (the rate it could send over the rate it does), and
//               whether it reports at all, since a publisher whose link falls below its media rate goes silent. Only
//               while the relay has the exposure and sends it on to viewers: headroom is measured against what is
//               sent, and an exposure nobody watches sends next to nothing. Each reading missing is `unknown`; a
//               publisher that reports nothing (an agent from before, a publisher without reports) isn't judged by it.
//
// An agent from before an exposure was one path names each path's series by a `rendition` dimension, always `default`
// now (src/topology/renditions.ts), and its relay's by the same: each series is judged on its own, by the worst of
// each check, so those agents' reports are judged as anyone's.
//
// A pushed stream's exposures (a stream with no source: a phone, a PC, OBS) stand whether or not anyone publishes
// them (docs/shows.md, Going live), so they are asked for only while someone does: its ingest path while it is ready,
// which is while it has a publisher, and its relay while it is announced there. Until then they are `idle`, not down.
//
// A path nothing asked for isn't judged. An exposure of only such paths is `idle`; one whose camera is switched off is
// `off`.

/** Seconds of reports judged: as the other evaluators' (src/health/evaluators.ts). */
const WINDOW = 120;

/** The least share of the window something must be asked for to be judged: a reader that only just arrived isn't. */
const MIN_DEMAND = 0.25;

/**
 * What the relay must send on of an exposure, on average over the window, for it to be watched: well above what the
 * agent covering it reads itself (its catalog and its publisher's reports, a few kilobits a second), and below any
 * picture or sound. Not `relay.viewers`, which counts the agent's own reading session too.
 */
const WATCHED_BITRATE = 16_000;

/** Whether the relay sent an exposure on to viewers over the window (`WATCHED_BITRATE`), by its egress readings. */
const isWatched = (egress: readonly Reading[]) => egress.some(reading => reading.summary.avg >= WATCHED_BITRATE);

/** What the topology expects of an exposure. */
export interface ExposureContext {
  /** Whether an exposure downstream is published from it: its path is read by a publisher for as long as it runs. */
  published: boolean;
  /** The exposure it is published from, if it is. */
  upstreamExposureId: string | null;
  /** Whether its stream's camera is switched off. */
  sourceOff: boolean;
  /** Whether its stream is pushed: it has no source device, so it is there only while someone publishes it. */
  pushed: boolean;
}

/** What the topology expects of the exposure; undefined once it is gone. */
export async function exposureContext({ organisationId, entityId }: Subject): Promise<ExposureContext | undefined> {
  const db = useDB({ trusted: true });
  const [exposure] = await db
    .select({
      streamId: exposures.streamId,
      upstreamExposureId: exposures.upstreamExposureId,
      sourceDeviceId: streams.sourceDeviceId,
      cameraState: cameras.state
    })
    .from(exposures)
    .innerJoin(streams, eq(streams.id, exposures.streamId))
    .leftJoin(cameras, eq(cameras.id, streams.sourceDeviceId))
    .where(and(eq(exposures.organisationId, organisationId), eq(exposures.id, entityId)));
  if (exposure === undefined) return undefined;
  const [downstream] = await db
    .select({ id: exposures.id })
    .from(exposures)
    .where(and(eq(exposures.organisationId, organisationId), eq(exposures.upstreamExposureId, entityId)))
    .limit(1);
  return {
    published: downstream !== undefined,
    upstreamExposureId: exposure.upstreamExposureId,
    sourceOff: exposure.cameraState !== null && exposure.cameraState !== 'enabled',
    pushed: exposure.sourceDeviceId === null
  };
}

/** One hop's findings, and whether anything asked for it: undefined when nothing was reported of it. */
interface Part {
  demanded: boolean;
  findings: Finding[];
}

/**
 * What a part is judged from: the evaluation, the reporter's metrics, what the topology expects, and the seconds back
 * to judge.
 */
interface Judged {
  input: EvaluationInput<ExposureContext>;
  metrics: EvaluationInput<ExposureContext>['metrics'];
  context: ExposureContext;
  window: number;
}

export async function evaluateExposure(input: EvaluationInput<ExposureContext>): Promise<Verdict> {
  // Off before anything else; then each hop that reported, judged only where something asked for it. With none
  // reporting there is nothing to judge by, and with none asked for the exposure is idle.
  if (input.context.sourceOff) return inactive('off', 'source', 'Its camera is switched off');
  const judged: Judged = { input, metrics: input.metrics, context: input.context, window: windowOf(input, WINDOW) };
  const paths = await pathPart(judged);
  const relay = await relayPart(judged);
  const uplink = await uplinkPart(judged);
  const parts = [paths, relay, uplink].filter(part => part !== undefined);
  if (parts.length === 0)
    return verdictOf([unknownFinding('reports', `Nothing reported in the last ${period(judged.window)}`)]);
  const demanded = parts.filter(part => part.demanded);
  if (demanded.length === 0) return inactive('idle', 'demand', 'Idle: nothing is reading it');
  return verdictOf(demanded.flatMap(part => part.findings));
}

/** A share, clamped to what a share can be. */
function share(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** The worse of two findings of one check; the first when neither is. */
function worse(current: Finding | undefined, candidate: Finding): Finding {
  if (current === undefined) return candidate;
  return isWorse(candidate.health, current.health) ? candidate : current;
}

/** Each check's worst finding, of several series'. */
function worstOfEach(findings: Finding[]): Finding[] {
  const worst = new Map<string, Finding>();
  for (const finding of findings) worst.set(finding.check, worse(worst.get(finding.check), finding));
  return [...worst.values()];
}

/**
 * Each series' reading of a metric, by the rendition an agent from before an exposure was one path names it by, or
 * none: the exposure's path.
 */
function bySeries(readings: Reading[]): Map<string, Reading> {
  return new Map(readings.map(reading => [reading.dimensions.rendition ?? '', reading]));
}

/** What the reporter said of the exposure's paths over the window, each metric by series. */
interface PathReadings {
  ready: Map<string, Reading>;
  read: Map<string, Reading>;
  readers: Map<string, Reading>;
  ingest: Map<string, Reading>;
  errors: Map<string, Reading>;
  publisher: Map<string, Reading>;
}

async function pathReadings({ metrics, window }: Judged): Promise<PathReadings> {
  const [ready, read, readers, ingest, errors, publisher] = await Promise.all([
    metrics.over(pathMetrics.ready, window),
    metrics.over(pathMetrics.read, window),
    metrics.over(pathMetrics.readers, window),
    metrics.over(pathMetrics.ingestBitrate, window),
    metrics.over(pathMetrics.ingestFrameErrors, window),
    metrics.over(pathMetrics.publisherEgressBitrate, window)
  ]);
  return {
    ready: bySeries(ready),
    read: bySeries(read),
    readers: bySeries(readers),
    ingest: bySeries(ingest),
    errors: bySeries(errors),
    publisher: bySeries(publisher)
  };
}

/**
 * The share of the window a path was asked for. A pushed one's, while it was published to. All of it when a publisher
 * is planned to read it, whether or not the publisher is there; otherwise for as long as it was read. An agent that doesn't say is taken to be read while it
 * had readers, and one that says neither is judged as it always was.
 */
function demandFor(series: string, readings: PathReadings, context: ExposureContext): number {
  // A pushed path is asked for while it has a publisher, which is while it is ready.
  if (context.pushed) return share(readings.ready.get(series)?.summary.avg ?? 0);
  if (context.published) return 1;
  const asked = readings.read.get(series) ?? readings.readers.get(series);
  return asked === undefined ? 1 : share(asked.summary.avg);
}

/** A path's series, and the share of the window it was asked for. */
interface Asked {
  series: string;
  demand: number;
}

/** One path's findings, for the share of the window it was asked for. */
function pathFindings({ series, demand }: Asked, readings: PathReadings, { context, window }: Judged) {
  const findings: Finding[] = [];
  const ready = readings.ready.get(series);
  if (ready !== undefined) findings.push(readyFinding(ready, demand, window));
  const received = readings.ingest.get(series);
  if (received !== undefined) findings.push(ingestFinding(received, window));
  const erring = readings.errors.get(series);
  if (erring !== undefined) findings.push(errorsFinding(erring, window));
  // A publisher reads all a path receives, so only what it receives says how much that should be.
  const sent = context.published ? readings.publisher.get(series) : undefined;
  const flowing = received !== undefined && received.summary.avg > 0;
  if (sent !== undefined && flowing) findings.push(publisherFinding(sent, received, window));
  return findings;
}

/**
 * The paths' findings: each check's worst, of the series asked for. Undefined when no path reported being ready or
 * not, as for an exposure this reporter only publishes.
 */
async function pathPart(judged: Judged): Promise<Part | undefined> {
  const readings = await pathReadings(judged);
  if (readings.ready.size === 0) return undefined;
  const asked = [...readings.ready.keys()]
    .map((series): Asked => ({ series, demand: demandFor(series, readings, judged.context) }))
    .filter(({ demand }) => demand >= MIN_DEMAND);
  const findings = asked.flatMap(each => pathFindings(each, readings, judged));
  return { demanded: asked.length > 0, findings: worstOfEach(findings) };
}

/** Whether the path was ready for as much of the window as it was asked for. */
function readyFinding(reading: Reading, demand: number, window: number): Finding {
  const value = share(reading.summary.avg / demand);
  const throughout = demand === 1;
  // Starting up when a reader arrives takes a moment, which a path read throughout never has to.
  const degradedBelow = throughout ? 0.99 : 0.8;
  const health: Health = value < 0.5 ? 'unhealthy' : value < degradedBelow ? 'degraded' : 'healthy';
  const label = pathMetrics.ready.label;
  const formatted = formatShare(value, FINDINGS_LOCALE);
  const summary = throughout
    ? `${label} ${formatted} of the last ${period(window)}`
    : `${label} ${formatted} of the time it was read in the last ${period(window)}`;
  return { check: pathMetrics.ready.name, health, summary, evidence: [evidenceOf(reading, value)] };
}

/** Whether the path received anything from its source. */
function ingestFinding(reading: Reading, window: number): Finding {
  const metric = pathMetrics.ingestBitrate;
  const value = reading.summary.avg;
  const formatted = formatMetric(value, metric.unit, FINDINGS_LOCALE);
  return {
    check: metric.name,
    health: value < 1 ? 'unhealthy' : 'healthy',
    summary: `${metric.label} ${formatted} (mean of the last ${period(window)})`,
    evidence: [evidenceOf(reading, value)]
  };
}

/** Whether what the path received was damaged. */
function errorsFinding(reading: Reading, window: number): Finding {
  const metric = pathMetrics.ingestFrameErrors;
  const value = reading.summary.avg;
  const formatted = formatMetric(value, metric.unit, FINDINGS_LOCALE);
  return {
    check: metric.name,
    health: value > 5 ? 'unhealthy' : value > 0 ? 'degraded' : 'healthy',
    summary: `${metric.label} ${formatted} (mean of the last ${period(window)})`,
    evidence: [evidenceOf(reading, value)]
  };
}

/** Whether the path's publisher read what it received: a publisher reads all of it, for as long as it runs. */
function publisherFinding(sent: Reading, received: Reading, window: number): Finding {
  const value = sent.summary.avg / received.summary.avg;
  const health: Health = value < 0.5 ? 'unhealthy' : value < 0.9 ? 'degraded' : 'healthy';
  const formatted = formatShare(share(value), FINDINGS_LOCALE);
  return {
    check: pathMetrics.publisherEgressBitrate.name,
    health,
    summary: `Its publisher read ${formatted} of what the path received in the last ${period(window)}`,
    evidence: [evidenceOf(sent, value)]
  };
}

/** Whether the relay had the exposure to give for the window: announced there, its catalog read back. */
function announcedFinding(reading: Reading, window: number): Finding {
  const value = reading.summary.avg;
  const health: Health = value < 0.5 ? 'unhealthy' : value < 0.99 ? 'degraded' : 'healthy';
  const formatted = formatShare(value, FINDINGS_LOCALE);
  return {
    check: relayMetrics.announced.name,
    health,
    summary: `${relayMetrics.announced.label} ${formatted} of the last ${period(window)}`,
    evidence: [evidenceOf(reading, value)]
  };
}

/**
 * The relay's finding: whether it had the exposure to give, by the worst of its series. Undefined when nothing was
 * reported of the relay, as for an exposure that isn't published. An agent from before it said whether the relay has
 * it reports only what the relay carried, which says how much was watched, not whether it works: then there is
 * nothing to judge by.
 */
async function relayPart(judged: Judged): Promise<Part | undefined> {
  const { metrics, window, context } = judged;
  const [announced, carried, egress] = await Promise.all([
    metrics.over(relayMetrics.announced, window),
    metrics.over(relayMetrics.ingestBitrate, window),
    metrics.over(relayMetrics.egressBitrate, window)
  ]);
  if (announced.length > 0) {
    // A pushed stream's relay is asked for only while someone publishes it, as long as it was there for a while.
    const asked = context.pushed ? announced.filter(reading => reading.summary.avg >= MIN_DEMAND) : announced;
    const findings = worstOfEach(asked.map(reading => announcedFinding(reading, window)));
    // Viewers fall behind only where there are viewers: the agent's own catalog and report reads skip frames too.
    if (asked.length > 0 && isWatched(egress)) findings.push(await judgedCause(judged.input, STALE));
    return { demanded: asked.length > 0, findings };
  }
  if (carried.length === 0) return undefined;
  const summary = "Its agent doesn't say whether the relay has it";
  return { demanded: true, findings: [unknownFinding(relayMetrics.announced.name, summary)] };
}

/** A check whose finding, when it is not healthy, says what it means rather than what it measured. */
interface CauseCheck {
  metric: MetricDefinition;
  check: Check<unknown>;
  /** What is wrong, given the value the finding cites. */
  cause: (value: number) => string;
}

/** A metric's value as findings write it. */
function formatted(metric: MetricDefinition, value: number): string {
  return formatMetric(value, metric.unit, FINDINGS_LOCALE);
}

/** Of what the relay had for viewers, what it skipped as they fell behind: more than 5% over the window is a finding. */
const STALE: CauseCheck = {
  metric: relayMetrics.staleShare,
  check: ceiling(relayMetrics.staleShare, { over: WINDOW, degradedAbove: 0.05 }),
  cause: value =>
    `Viewers are falling behind (${formatted(relayMetrics.staleShare, value)} skipped for slow viewers in the last ${period(WINDOW)})`
};

/** The uplink's checks, by `@moq/hang`'s publisher thresholds: can it carry what is asked of it. */
const UPLINK: CauseCheck[] = [
  {
    metric: uplinkMetrics.rtt,
    check: ceiling(uplinkMetrics.rtt, { over: WINDOW, degradedAbove: 300, unhealthyAbove: 800 }),
    cause: value => `The uplink is slow to answer (round trip ${formatted(uplinkMetrics.rtt, value)})`
  },
  {
    metric: uplinkMetrics.loss,
    check: ceiling(uplinkMetrics.loss, { over: WINDOW, degradedAbove: 0.02, unhealthyAbove: 0.1 }),
    cause: value => `The uplink is losing what it sends (loss ${formatted(uplinkMetrics.loss, value)})`
  },
  {
    metric: uplinkMetrics.headroom,
    check: floor(uplinkMetrics.headroom, { over: WINDOW, degradedBelow: 1.5, unhealthyBelow: 1 }),
    cause: value => `The uplink cannot carry this stream (headroom ${formatted(uplinkMetrics.headroom, value)})`
  },
  {
    // Announced and watched, yet the publisher has stopped reporting: its link is below its media rate.
    metric: uplinkMetrics.reported,
    check: shareCheck(uplinkMetrics.reported, { over: WINDOW, degradedBelow: 0.9, unhealthyBelow: 0.5 }),
    cause: value =>
      `The publisher has stopped reporting, as when its uplink is below the stream's rate (reported ${formatShare(value, FINDINGS_LOCALE)} of the time)`
  }
];

/** `check`'s finding, as its cause where it is not healthy; `unknown` with nothing to judge by. */
async function judgedCause(input: EvaluationInput<ExposureContext>, { metric, check, cause }: CauseCheck) {
  const finding = (await check(input)) ?? unknownFinding(metric.name, `${metric.label}: nothing reported`);
  const value = finding.evidence[0]?.value;
  const failing = finding.health === 'degraded' || finding.health === 'unhealthy';
  return failing && value !== undefined ? { ...finding, summary: cause(value) } : finding;
}

/**
 * The uplink's findings, while the relay has the exposure and sends it on to viewers. Undefined when it doesn't, or
 * when its publisher reported nothing of its uplink in the window.
 */
async function uplinkPart(judged: Judged): Promise<Part | undefined> {
  const { metrics, window } = judged;
  const [announced, egress, ...reported] = await Promise.all([
    metrics.over(relayMetrics.announced, window),
    metrics.over(relayMetrics.egressBitrate, window),
    ...UPLINK.map(({ metric }) => metrics.over(metric, window))
  ]);
  if (reported.every(readings => readings.length === 0)) return undefined;
  const there = announced.some(reading => reading.summary.avg >= MIN_DEMAND);
  if (!there || !isWatched(egress)) return undefined;
  const findings = await Promise.all(UPLINK.map(each => judgedCause(judged.input, each)));
  return { demanded: true, findings };
}
