import { formatMetric, formatShare, pathMetrics, relayMetrics } from '@conservationtv/reports';
import { and, eq } from 'drizzle-orm';
import { cameras, exposures, streams } from '../db/schema.ts';
import { useDB } from '../db/transaction.ts';
import { evidenceOf, period } from './checks.ts';
import {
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
//               how many, is charted, not judged: it is how much is watched.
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

const WINDOW = 120;

const MIN_DEMAND = 0.25;

/** What the topology expects of an exposure. */
export interface ExposureContext {
  /** Whether an exposure downstream is published from it: its path is read by a publisher for as long as it runs. */
  published: boolean;
  upstreamExposureId: string | null;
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

interface Part {
  demanded: boolean;
  findings: Finding[];
}

interface Judged {
  metrics: EvaluationInput<ExposureContext>['metrics'];
  context: ExposureContext;
  window: number;
}

export async function evaluateExposure(input: EvaluationInput<ExposureContext>): Promise<Verdict> {
  if (input.context.sourceOff) return inactive('off', 'source', 'Its camera is switched off');
  const judged: Judged = { metrics: input.metrics, context: input.context, window: windowOf(input, WINDOW) };
  const paths = await pathPart(judged);
  const relay = await relayPart(judged);
  const parts = [paths, relay].filter(part => part !== undefined);
  if (parts.length === 0)
    return verdictOf([unknownFinding('reports', `Nothing reported in the last ${period(judged.window)}`)]);
  const demanded = parts.filter(part => part.demanded);
  if (demanded.length === 0) return inactive('idle', 'demand', 'Idle: nothing is reading it');
  return verdictOf(demanded.flatMap(part => part.findings));
}

function share(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function worse(current: Finding | undefined, candidate: Finding): Finding {
  if (current === undefined) return candidate;
  return isWorse(candidate.health, current.health) ? candidate : current;
}

function worstOfEach(findings: Finding[]): Finding[] {
  const worst = new Map<string, Finding>();
  for (const finding of findings) worst.set(finding.check, worse(worst.get(finding.check), finding));
  return [...worst.values()];
}

function bySeries(readings: Reading[]): Map<string, Reading> {
  return new Map(readings.map(reading => [reading.dimensions.rendition ?? '', reading]));
}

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

function demandFor(series: string, readings: PathReadings, context: ExposureContext): number {
  if (context.pushed) return share(readings.ready.get(series)?.summary.avg ?? 0);
  if (context.published) return 1;
  const asked = readings.read.get(series) ?? readings.readers.get(series);
  return asked === undefined ? 1 : share(asked.summary.avg);
}

interface Asked {
  series: string;
  demand: number;
}

function pathFindings({ series, demand }: Asked, readings: PathReadings, { context, window }: Judged) {
  const findings: Finding[] = [];
  const ready = readings.ready.get(series);
  if (ready !== undefined) findings.push(readyFinding(ready, demand, window));
  const received = readings.ingest.get(series);
  if (received !== undefined) findings.push(ingestFinding(received, window));
  const erring = readings.errors.get(series);
  if (erring !== undefined) findings.push(errorsFinding(erring, window));
  const sent = context.published ? readings.publisher.get(series) : undefined;
  const flowing = received !== undefined && received.summary.avg > 0;
  if (sent !== undefined && flowing) findings.push(publisherFinding(sent, received, window));
  return findings;
}

async function pathPart(judged: Judged): Promise<Part | undefined> {
  const readings = await pathReadings(judged);
  if (readings.ready.size === 0) return undefined;
  const asked = [...readings.ready.keys()]
    .map((series): Asked => ({ series, demand: demandFor(series, readings, judged.context) }))
    .filter(({ demand }) => demand >= MIN_DEMAND);
  const findings = asked.flatMap(each => pathFindings(each, readings, judged));
  return { demanded: asked.length > 0, findings: worstOfEach(findings) };
}

function readyFinding(reading: Reading, demand: number, window: number): Finding {
  const value = share(reading.summary.avg / demand);
  const throughout = demand === 1;
  const degradedBelow = throughout ? 0.99 : 0.8;
  const health: Health = value < 0.5 ? 'unhealthy' : value < degradedBelow ? 'degraded' : 'healthy';
  const label = pathMetrics.ready.label;
  const formatted = formatShare(value, FINDINGS_LOCALE);
  const summary = throughout
    ? `${label} ${formatted} of the last ${period(window)}`
    : `${label} ${formatted} of the time it was read in the last ${period(window)}`;
  return { check: pathMetrics.ready.name, health, summary, evidence: [evidenceOf(reading, value)] };
}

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

async function relayPart({ metrics, window, context }: Judged): Promise<Part | undefined> {
  const [announced, carried] = await Promise.all([
    metrics.over(relayMetrics.announced, window),
    metrics.over(relayMetrics.ingestBitrate, window)
  ]);
  if (announced.length > 0) {
    const asked = context.pushed ? announced.filter(reading => reading.summary.avg >= MIN_DEMAND) : announced;
    const findings = asked.map(reading => announcedFinding(reading, window));
    return { demanded: asked.length > 0, findings: worstOfEach(findings) };
  }
  if (carried.length === 0) return undefined;
  const summary = "Its agent doesn't say whether the relay has it";
  return { demanded: true, findings: [unknownFinding(relayMetrics.announced.name, summary)] };
}
