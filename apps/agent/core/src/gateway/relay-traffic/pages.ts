import { exposureSubject, relayMetrics } from '@conservationtv/reports';
import { getLogger } from '@logtape/logtape';
import { z } from 'zod';
import { type Journal, useJournal } from '../../reporting/journal.ts';
import { type IntervalSamples, REPORT_INTERVAL_MS, Sampler } from '../../reporting/sampler.ts';

const logger = getLogger(['agent', 'relay-traffic', 'pages']);

// Whether a relay that answers with a stats page has each exposure the agent covers there, and what it receives of it.
// A hosted relay an encoder publishes to itself (an IRLrelays relay) has no agent of its own and publishes no stats by
// MoQ: it answers a private URL as an SRT Live Server's stats page (NOALBS's `SrtLiveServer` stream server, whichever
// protocol it is published by), `publishers` by publisher while something publishes, each with the `bitrate` it
// receives in kilobits a second, and none while nothing does. One relay carries one stream, so whatever publishes
// there is the exposure.
//
// Each page is asked every few seconds, and the exposure reported about as any on a relay is (streams/relay-check.ts,
// runtime.ts): whether the relay has it (`relay.announced`), what it receives (`relay.ingest.bitrate`), and an event
// when it comes or goes (`broadcast.announced`, `broadcast.withdrawn`). A page that cannot be read, or answers
// something else, adds nothing for that sample: a gap, not a relay without the exposure.

/** How often each page is asked; each exposure's summary is submitted every `REPORT_INTERVAL_MS`. */
const SAMPLE_MS = 5_000;

/** How long a page has to answer, before that sample is left out: under a sample, so a slow one skips none. */
const TIMEOUT_MS = 4_000;

/** One publisher on an SRT Live Server's stats page, as far as it is read: kilobits a second, when it says. */
const PublisherSchema = z.looseObject({ bitrate: z.number().optional() });
type Publisher = z.output<typeof PublisherSchema>;

/** An SRT Live Server's stats page, as far as it is read: who publishes now, by publisher. */
const StatsSchema = z.looseObject({ publishers: z.record(z.string(), PublisherSchema).nullish() });
type Stats = z.output<typeof StatsSchema>;

/** A stats page to poll, and the exposure it says of. Its URL is a secret: never logged. */
export const PolledPageSchema = z.object({ exposureId: z.string(), url: z.url() });
export type PolledPage = z.output<typeof PolledPageSchema>;

/** What a page said: whether anything publishes to the relay, and the bits a second it receives. */
interface PageReading {
  publishing: boolean;
  bitrate: number;
}

/** Ask a page once. Throws if it does not answer in time, answers an error, or answers something else. */
async function readPage(url: string): Promise<PageReading> {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`The relay answered HTTP ${response.status} for its stats`);
  const stats: Stats = StatsSchema.parse(await response.json());
  const publishers: Publisher[] = Object.values(stats.publishers ?? {});
  const kilobits = publishers.reduce((total, publisher) => total + (publisher.bitrate ?? 0), 0);
  return { publishing: publishers.length > 0, bitrate: kilobits * 1000 };
}

/**
 * Whether each relay with a stats page has the exposure the agent covers there, each polled while it is given,
 * reported while there are any.
 */
export class RelayPages {
  /** Each page polled, by its exposure. */
  private pages = new Map<string, PolledPage>();
  private readonly sampler: Sampler<object>;
  private readonly journal: Journal;
  /** The exposures the relays had at the last sample: what a change is told from. */
  private had = new Set<string>();
  /** The exposures whose page could not be read at the last sample: said once, not every sample. */
  private unread = new Set<string>();

  constructor() {
    this.journal = useJournal();
    this.sampler = new Sampler<object>({
      stopped: {},
      sample: samples => this.sample(samples),
      target: exposureId => ({ subjectId: exposureSubject(exposureId), dimensions: {} })
    });
  }

  /** How many pages are polled. */
  get size(): number {
    return this.pages.size;
  }

  /** Polls each page, and no other. */
  set(pages: PolledPage[]): void {
    this.pages = new Map(pages.map(page => [page.exposureId, page]));
    this.had = new Set([...this.had].filter(exposureId => this.pages.has(exposureId)));
    this.unread = new Set([...this.unread].filter(exposureId => this.pages.has(exposureId)));
    const polling = this.pages.size > 0;
    if (polling && !this.sampler.running) this.sampler.start({ sampleMs: SAMPLE_MS, reportMs: REPORT_INTERVAL_MS });
    if (!polling && this.sampler.running) this.sampler.stop();
  }

  close(): void {
    this.set([]);
  }

  /** Stop the timer for good when the agent stops. */
  dispose(): void {
    this.close();
    this.sampler.dispose();
  }

  /** Ask every page at once, and sample what each said. */
  private async sample(samples: IntervalSamples): Promise<void> {
    const pages = [...this.pages.values()];
    const readings = await Promise.allSettled(pages.map(page => readPage(page.url)));
    readings.forEach((reading, index) => {
      // SAFETY: `readings` has one result for each of `pages`, in order.
      const { exposureId } = pages[index]!;
      // One removed while its page was asked is no longer reported about.
      if (!this.pages.has(exposureId)) return;
      if (reading.status === 'fulfilled') return this.read(samples, exposureId, reading.value);
      // The error may quote the URL, which is a secret: only what kind of failure it was is said.
      this.failed(exposureId, reading.reason instanceof Error ? reading.reason.name : 'Error');
    });
  }

  /** Sample what a page said of its exposure, and say when the relay came to have it, or lost it. */
  private read(samples: IntervalSamples, exposureId: string, { publishing, bitrate }: PageReading): void {
    if (this.unread.delete(exposureId)) logger.info('The stats page for {exposureId} answers again', { exposureId });
    samples.add(exposureId, relayMetrics.announced, publishing ? 1 : 0);
    samples.add(exposureId, relayMetrics.ingestBitrate, bitrate);
    if (publishing === this.had.has(exposureId)) return;
    if (publishing) this.had.add(exposureId);
    else this.had.delete(exposureId);
    const type = publishing ? 'broadcast.announced' : 'broadcast.withdrawn';
    this.journal.event(type, {}, exposureSubject(exposureId));
  }

  /** Say that a page could not be read, the first time it cannot. */
  private failed(exposureId: string, reason: string): void {
    if (this.unread.has(exposureId)) return;
    this.unread.add(exposureId);
    logger.error('The stats page for {exposureId} could not be read: {reason}', { exposureId, reason });
  }
}
