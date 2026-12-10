import { exposureSubject, relayMetrics } from '@conservationtv/reports';
import type { BehaviorSubject } from 'rxjs';
import { z } from 'zod';
import { type IntervalSamples, REPORT_INTERVAL_MS, Sampler, type SamplerStatus } from '../../reporting/sampler.ts';
import { RelayCheck } from '../streams/relay-check.ts';
import { type ChildTraffic, type Counters, followStats, type NodeTraffic, type Traffic } from './follow.ts';
import { PolledPageSchema, RelayPages } from './pages.ts';

// The `relayTraffic` key: what the MoQ relays carry of the exposures the agent covers, as the relays count it. The
// stats path the studio API hands out (`organisations.gateways.stats.connect`) is the organisation's root on the relay,
// where each relay node serving it mounts its view of the root's traffic (follow.ts): what it received and sent of each
// delivery beneath the root, by stats tier, which are summed. The agent follows every node's, samples every few
// seconds how fast each exposure's delivery's counters moved, and each interval submits each exposure's summary
// (reporting/sampler.ts): what the relays received of it, which is what actually left this agent for the internet, what
// they sent on to its viewers, and how many watch.
//
// The spec says where to read the stats, each URL carrying its token, and each exposure by the path its broadcasts
// are beneath on the relay (gateway/configuration.ts, from the `streams` key's publishers and the exposures it
// watches), so the publishers' own URLs and tokens never reach it. With no exposures the relays are still followed, and
// nothing is reported.
//
// The agent covers some exposures it does not publish: one a browser publishes straight to the relay, or one nobody
// else covers (docs/shows.md, Health and stats without an agent). For each it is told where to read it (`watched`), and
// reads its catalog back through the relay, as the `streams` key does for each exposure it publishes
// (streams/relay-check.ts): that says whether the relay has it (`relay.announced`), which for these is whether anyone
// is publishing it at all, since what the relay carries depends on who watches. A renewed watch is the same check, read
// with the new token (relay-check.ts), so it is never taken for the exposure going. A renewed stats token is a new URL: it is followed afresh and the old one stopped, which takes each node's counters with it
// until the new connection's first frame, so the sample or two after a renewal have no rates. The rest of that
// interval's samples still make its summary.
//
// A relay that publishes no stats by MoQ but answers with a stats page (an IRLrelays relay) is covered the same way:
// each exposure there is named with its page (`pages`), which is polled for whether the relay has it and what it
// receives (pages.ts). Those are reported about on their own, whether or not any MoQ relay is followed.

/** Where to read a relay's traffic stats: the URL to dial, carrying its token as `?jwt=`. */
const RelayStatsSourceSchema = z.object({ connect: z.url() });
export type RelayStatsSource = z.output<typeof RelayStatsSourceSchema>;

/** An exposure the agent publishes, by the path its broadcasts are beneath on the relay, with its trailing slash. */
const ExposurePathSchema = z.object({ exposureId: z.string(), prefix: z.string() });
type ExposurePath = z.output<typeof ExposurePathSchema>;

/**
 * An exposure the agent covers but does not publish, to watch on the relay: the URL to dial, carrying its read token
 * as `?jwt=`, and its broadcast there.
 */
const WatchedBroadcastSchema = z.object({ exposureId: z.string(), connect: z.url(), broadcast: z.string().min(1) });
export type WatchedBroadcast = z.output<typeof WatchedBroadcastSchema>;

/** The relays' stats to read, the exposures to report what they carry of, and those to watch there. */
export const RelayTrafficSpecSchema = z.object({
  /** Each relay's stats, followed while it is named. */
  sources: z.array(RelayStatsSourceSchema),
  /** The exposures to report about, each by the path its broadcasts are beneath on the relay. */
  exposures: z.array(ExposurePathSchema),
  /** The exposures it covers but does not publish, each watched on the relay while it is named. */
  watched: z.array(WatchedBroadcastSchema).default([]),
  /** The exposures it covers on a relay that answers with a stats page, each polled while it is named. */
  pages: z.array(PolledPageSchema).default([])
});
export type RelayTrafficSpec = z.output<typeof RelayTrafficSpecSchema>;

/** How often the counters are sampled; each exposure's summary is submitted every `REPORT_INTERVAL_MS`. */
const SAMPLE_MS = 5_000;

/** What following the relays adds to their sampler's status. */
interface RelayReads {
  /** How many stats sources are followed. */
  sources: number;
  /** How many relay nodes' counters there are. */
  nodes: number;
  /** How many relays' stats pages are polled. */
  pages: number;
  /** ISO 8601: when the counters were last sampled. */
  lastSampledAt: string | null;
}

export type RelayTrafficStatus = SamplerStatus & RelayReads;

/**
 * Reports what the relays carry of the exposures the agent covers, from the stats each relay node publishes, and
 * whether the relay has each it watches, or, on a relay with a stats page, each its page says of.
 */
export class RelayTrafficRuntime {
  readonly status$: BehaviorSubject<RelayTrafficStatus>;
  private readonly sampler: Sampler<RelayReads>;
  private readonly relayCheck = new RelayCheck();
  private readonly relayPages = new RelayPages();
  /** Each stats source being followed, by its URL, with how to stop following it. */
  private readonly sources = new Map<string, () => void>();
  private readonly counters: Counters = new Map();
  private paths: ExposurePath[] = [];
  private previous: Counters | undefined = undefined;
  private previousAt = 0;

  constructor() {
    this.sampler = new Sampler<RelayReads>({
      stopped: { sources: 0, nodes: 0, pages: 0, lastSampledAt: null },
      sample: samples => this.sample(samples)
    });
    this.status$ = this.sampler.status$;
  }

  /**
   * Follow the stats at each of the spec's sources, report about each of its exposures, watch each it names to
   * watch, and poll each page it names. A source, watch or page no longer given is stopped; a source that is new (as
   * a renewed token is) is started afresh, and a watch with a renewed token carries on with it.
   */
  async apply(spec: RelayTrafficSpec): Promise<void> {
    this.relayCheck.set(spec.watched);
    this.relayPages.set(spec.pages);
    this.follow(spec.sources.map(({ connect }) => connect));
    this.paths = spec.exposures;
    this.sampler.update({ sources: this.sources.size, pages: this.relayPages.size });
    if (this.sources.size === 0) return this.stopSampling();
    if (this.sampler.running) return;
    this.previous = undefined;
    this.sampler.start({ sampleMs: SAMPLE_MS, reportMs: REPORT_INTERVAL_MS });
  }

  /**
   * Stop following every source, watching every exposure and polling every page, and drop what was not submitted. Safe
   * when it never started.
   */
  async teardown(): Promise<void> {
    this.relayCheck.close();
    this.relayPages.close();
    this.sampler.update({ pages: 0 });
    this.stopSampling();
  }

  /** Stop following every source, and drop what was not submitted. */
  private stopSampling(): void {
    this.follow([]);
    this.paths = [];
    this.previous = undefined;
    this.sampler.stop();
    this.sampler.update({ sources: 0, nodes: 0 });
  }

  /** Stop following and sampling for good when the agent stops; not a removal, so the status is left as it was. */
  dispose(): void {
    this.follow([]);
    this.relayCheck.dispose();
    this.relayPages.dispose();
    this.sampler.dispose();
  }

  /** Follow the stats at each of `urls`, and only those. */
  private follow(urls: string[]): void {
    for (const [url, stop] of this.sources) {
      if (urls.includes(url)) continue;
      stop();
      this.sources.delete(url);
    }
    for (const url of urls) if (!this.sources.has(url)) this.sources.set(url, followStats(url, this.counters));
  }

  /** Sample each exposure's rates since the last sample. */
  private sample(samples: IntervalSamples): void {
    const now = Date.now();
    const snapshot = copyCounters(this.counters);
    const previous = this.previous;
    if (previous !== undefined) {
      const seconds = (now - this.previousAt) / 1000;
      for (const path of this.paths) addSamples(samples, path, snapshot, previous, seconds);
    }
    this.previous = snapshot;
    this.previousAt = now;
    const at = new Date(now);
    this.sampler.update({ nodes: snapshot.size, lastSampledAt: at.toISOString() });
  }
}

/** Add an exposure's rates to its interval, each only when some node had its stats at both samples. */
function addSamples(
  samples: IntervalSamples,
  path: ExposurePath,
  snapshot: Counters,
  previous: Counters,
  seconds: number
): void {
  const subject = exposureSubject(path.exposureId);
  const received = rate(snapshot, previous, 'received', path, seconds);
  const sent = rate(snapshot, previous, 'sent', path, seconds);
  if (received !== undefined) samples.add(subject, relayMetrics.ingestBitrate, received);
  if (sent !== undefined) samples.add(subject, relayMetrics.egressBitrate, sent);
  if (sent !== undefined) samples.add(subject, relayMetrics.viewers, viewers(snapshot, path));
}

/** The counters as they are now: each node's view is replaced whole as states arrive, so a shallow copy holds. */
function copyCounters(counters: Counters): Counters {
  return new Map(counters);
}

/** Which way traffic went: what the relays received of an exposure, and what they sent of it. */
type Role = keyof ChildTraffic;

/**
 * The exposure's delivery as one of a node's children: the first segment of its path beneath the root the node's view is
 * of, or undefined when it is not beneath it.
 */
function childOf(prefix: string, root: string): string | undefined {
  const path = prefix.replace(/\/+$/, '');
  if (!path.startsWith(`${root}/`)) return undefined;
  return path.slice(root.length + 1).split('/')[0];
}

/** What a node's view says of the exposure's delivery, if anything. */
function trafficOf(view: NodeTraffic, path: ExposurePath): ChildTraffic | undefined {
  const child = childOf(path.prefix, view.root);
  return child === undefined ? undefined : view.children.get(child);
}

/**
 * Bits a second the exposure moved in `role` between two samples, summed over the nodes that had stats at both:
 * undefined when none did. A delivery new to a node since the previous sample counts from zero; one whose count went
 * back was reset, as by a relay restart, and gives nothing.
 */
function rate(
  snapshot: Counters,
  previous: Counters,
  role: Role,
  path: ExposurePath,
  seconds: number
): number | undefined {
  let bits: number | undefined = undefined;
  for (const [node, view] of snapshot) {
    // Only a node with stats in both samples has moved since one: a node's first state gives no rate.
    const before = previous.get(node);
    if (before === undefined) continue;
    bits = (bits ?? 0) + movedBits(trafficOf(view, path)?.[role], trafficOf(before, path)?.[role]);
  }
  return bits === undefined ? undefined : bits / seconds;
}

/** The bits moved between two of a node's counts of a delivery: from zero for a new one, nothing for a reset one. */
function movedBits(now: Traffic | undefined, before: Traffic | undefined): number {
  if (now === undefined) return 0;
  const moved = now.bytes - (before?.bytes ?? 0);
  return moved > 0 ? moved * 8 : 0;
}

/** How many sessions watch the exposure: on each node, the subscriptions it sent the delivery to, summed over nodes. */
function viewers(snapshot: Counters, path: ExposurePath): number {
  let total = 0;
  for (const view of snapshot.values()) {
    const sent = trafficOf(view, path)?.sent;
    if (sent !== undefined) total += Math.max(0, sent.broadcasts_started - sent.broadcasts_ended);
  }
  return total;
}
