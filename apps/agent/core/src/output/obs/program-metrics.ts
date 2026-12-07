import { forwardMetrics, previewMetrics, programMetrics, recorderMetrics } from '@conservationtv/reports';
import type { BehaviorSubject } from 'rxjs';
import {
  type ForwardReading,
  forwardRates,
  publisherRates,
  type Read,
  readMetricsPage
} from '../../mediamtx/metrics-page.ts';
import {
  addRate,
  type IntervalSamples,
  REPORT_INTERVAL_MS,
  Sampler,
  type SamplerStatus
} from '../../reporting/sampler.ts';
import { PROGRAM_PATH, type ProgramDestination } from './program.ts';
import type { ObsReading } from './watchdog.ts';

const SAMPLE_INTERVAL_MS = 5_000;

export interface ProgramSubjects {
  program: string;
  recorder: string | undefined;
}

export interface ProgramSource {
  readonly metricsUrl: string;
  /** Each of `show/program`'s forward destinations, by its place in the list (`pos` - 1). */
  destinations(): (ProgramDestination | undefined)[];
  moqPreviews(): Map<string, string>;
}

interface ProgramReads {
  lastScrapedAt: string | null;
}

export type ProgramMetricsStatus = SamplerStatus & ProgramReads;

interface Since {
  previous: Read;
  seconds: number;
}

interface FoundForward {
  id: string;
  reading: ForwardReading;
}

function forwardAt(read: Read, pos: number): FoundForward | undefined {
  // MediaMTX gives a destination a new ID whenever it starts afresh: its place in the list is what stays.
  for (const [id, reading] of read.forwards)
    if (reading.path === PROGRAM_PATH && reading.pos === pos) return { id, reading };
  return undefined;
}

export class ProgramMetrics {
  readonly status$: BehaviorSubject<ProgramMetricsStatus>;
  private readonly sampler: Sampler<ProgramReads>;
  private subjects: ProgramSubjects | undefined = undefined;
  private previous: Read | undefined = undefined;
  private previousObs: ObsReading | undefined = undefined;

  /** @param obs The watchdog's latest read of OBS, or null while it doesn't answer. */
  constructor(
    private readonly source: ProgramSource,
    private readonly obs: () => ObsReading | null
  ) {
    this.sampler = new Sampler<ProgramReads>({
      stopped: { lastScrapedAt: null },
      sample: samples => this.sample(samples)
    });
    this.status$ = this.sampler.status$;
  }

  /** Report about `subjects` from now on, starting the timer if it isn't running. */
  apply(subjects: ProgramSubjects): void {
    this.subjects = subjects;
    if (this.sampler.running) return;
    this.sampler.start({ sampleMs: SAMPLE_INTERVAL_MS, reportMs: REPORT_INTERVAL_MS });
  }

  stop(): void {
    this.subjects = undefined;
    this.previous = undefined;
    this.previousObs = undefined;
    this.sampler.stop();
  }

  /**
   * Sample OBS's latest reading, then the program MediaMTX's metrics page, into each subject's interval. A read of
   * the page that fails throws, for the status, having sampled OBS's.
   */
  private async sample(samples: IntervalSamples): Promise<void> {
    const subjects = this.subjects;
    if (subjects === undefined) return;
    this.sampleObs(samples, subjects);
    const { read } = await readMetricsPage(this.source.metricsUrl);
    const previous = this.previous;
    const seconds = previous === undefined ? 0 : (read.at - previous.at) / 1000;
    const since = previous === undefined || seconds <= 0 ? undefined : { previous, seconds };
    sampleProgram(samples, subjects.program, read, since);
    this.sampleDestinations(samples, read, since);
    this.sampleMoqPreviews(samples, read, since);
    this.previous = read;
    const at = new Date(read.at);
    this.sampler.update({ lastScrapedAt: at.toISOString() });
  }

  /**
   * Each forward destination of `show/program`, about the subject its place in the list says: connected while it is
   * forwarding, and what it was sent since the previous read, nothing while it has no destination in the read.
   */
  private sampleDestinations(samples: IntervalSamples, read: Read, since: Since | undefined): void {
    const rates = since === undefined ? undefined : forwardRates(read, since.previous, since.seconds);
    const destinations = this.source.destinations();
    for (const [index, destination] of destinations.entries()) {
      if (destination !== undefined) sampleDestination(samples, destination, forwardAt(read, index + 1), rates);
    }
  }

  /** Each preview published by MoQ: its CLI's read of the preview's path, from loopback. */
  private sampleMoqPreviews(samples: IntervalSamples, read: Read, since: Since | undefined): void {
    const rates = since === undefined ? undefined : publisherRates(read, since.previous, since.seconds);
    const reading = new Set<string>();
    for (const publisher of read.publishers.values()) reading.add(publisher.path);
    const previews = this.source.moqPreviews();
    for (const [path, subject] of previews) {
      samples.add(subject, previewMetrics.connected, reading.has(path) ? 1 : 0);
      if (rates !== undefined) samples.add(subject, previewMetrics.egressBitrate, rates.get(path) ?? 0);
    }
  }

  private sampleObs(samples: IntervalSamples, subjects: ProgramSubjects): void {
    const reading = this.obs();
    if (reading === null || reading.at === this.previousObs?.at) return;
    const previous = this.previousObs;
    this.previousObs = reading;
    const { stats, stream, record } = reading;
    const subject = subjects.program;
    samples.add(subject, programMetrics.fps, stats.activeFps);
    samples.add(subject, programMetrics.congestion, stream.outputCongestion);
    samples.add(subject, programMetrics.reconnecting, stream.outputReconnecting ? 1 : 0);
    if (previous !== undefined) sampleSkipped(samples, subject, reading, previous);
    if (subjects.recorder === undefined || record === undefined) return;
    samples.add(subjects.recorder, recorderMetrics.active, record.outputActive ? 1 : 0);
    samples.add(subjects.recorder, recorderMetrics.bytes, record.outputBytes);
  }
}

function sampleProgram(samples: IntervalSamples, subject: string, read: Read, since: Since | undefined): void {
  const reading = read.paths.get(PROGRAM_PATH);
  const ready = reading?.ready ?? 0;
  samples.add(subject, programMetrics.ready, ready > 0 ? 1 : 0);
  samples.add(subject, programMetrics.fallback, read.rtmpPublished.has(PROGRAM_PATH) ? 0 : 1);
  const before = since?.previous.paths.get(PROGRAM_PATH);
  if (reading === undefined || before === undefined || since === undefined) return;
  const values = samples.values(subject, programMetrics.ingestBitrate);
  addRate(values, reading.inboundBytes, before.inboundBytes, since.seconds, 8);
}

function sampleDestination(
  samples: IntervalSamples,
  destination: ProgramDestination,
  found: FoundForward | undefined,
  rates: Map<string, number> | undefined
): void {
  const { kind, subject } = destination;
  const metrics = kind === 'preview' ? previewMetrics : forwardMetrics;
  samples.add(subject, metrics.connected, found?.reading.state === 'forwarding' ? 1 : 0);
  if (rates === undefined) return;
  const rate = found === undefined ? 0 : rates.get(found.id);
  if (rate !== undefined) samples.add(subject, metrics.egressBitrate, rate);
}

function sampleSkipped(samples: IntervalSamples, subject: string, reading: ObsReading, previous: ObsReading): void {
  const seconds = (reading.at - previous.at) / 1000;
  if (seconds <= 0) return;
  const { stats } = reading;
  const render = samples.values(subject, programMetrics.renderSkipped);
  addRate(render, stats.renderSkippedFrames, previous.stats.renderSkippedFrames, seconds, 1);
  const output = samples.values(subject, programMetrics.outputSkipped);
  addRate(output, stats.outputSkippedFrames, previous.stats.outputSkippedFrames, seconds, 1);
}
