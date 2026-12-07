import type { Topology } from '@conservationtv/studio-sdk';

import { PLATFORM_NAMES, type SignalPlatform } from '@/components/signal/signal-system';
import type { ChannelWeekRead, WeekMetricSeries } from '@/queries/channels';

const CHANNEL_LIVE = 'channel.live';
const CHANNEL_VIEWERS = 'channel.viewers';
const FORWARD_CONNECTED = 'forward.connected';

const NOW_GRACE_MS = 3 * 60_000;

export interface WeekChannel {
  id: string;
  platform: SignalPlatform;
  platformName: string;
  handle: string;
  forwardIds: string[];
  /** Its page, under the organisation: the first output forwarded to it, or the channels when none is. */
  page: string;
}

/** The organisation's channels, oldest first, from its topology. */
export function weekChannelsOf(topology: Topology): WeekChannel[] {
  return topology.channels.map(channel => {
    const outputs = topology.outputs.filter(output =>
      output.forwards.some(forward => forward.channelId === channel.id)
    );
    const forwards = outputs.flatMap(output => output.forwards.filter(forward => forward.channelId === channel.id));
    const [first] = outputs;
    return {
      id: channel.id,
      platform: channel.kind,
      platformName: PLATFORM_NAMES[channel.kind],
      handle: channel.kind === 'twitch' && channel.externalLogin ? `/${channel.externalLogin}` : channel.name,
      forwardIds: forwards.map(forward => forward.id),
      page: first ? `outputs/${first.id}` : 'channels'
    };
  });
}

export interface WeekBucket {
  /** When it starts, in milliseconds. */
  at: number;
  /** How much of it the channel was on air, from 0 to 1. */
  live: number;
  /** Its mean viewers, where the platform counts them. */
  viewers: number | undefined;
}

export interface ChannelWeek {
  channel: WeekChannel;
  /** The buckets something was reported in, oldest first: a gap is a time nothing was. */
  buckets: WeekBucket[];
  onAirSeconds: number;
  /** The most that watched at once; none where the platform doesn't count them. */
  peak: number | undefined;
  /** The mean that watched while it was on air; none where the platform doesn't count them, or it never was. */
  average: number | undefined;
  liveNow: boolean;
  viewersNow: number | undefined;
}

export interface ChannelWeeks {
  from: number;
  to: number;
  step: number;
  weeks: ChannelWeek[];
}

interface MergedPoint {
  avg: number;
  max: number;
  last: number;
}

export function channelWeeksOf(read: ChannelWeekRead, channels: WeekChannel[]): ChannelWeeks {
  const range: WeekRange = { from: read.from, to: read.to, step: read.step };
  return { ...range, weeks: channels.map(channel => weekOf(channel, read.series, range)) };
}

/** The subjects a week is read about: each channel, and each forward to it. */
export function weekSubjectsOf(channels: WeekChannel[]): string[] {
  return channels.flatMap(channel => [
    `channel:${channel.id}`,
    ...channel.forwardIds.map(forwardId => `forward:${forwardId}`)
  ]);
}

interface WeekRange {
  from: number;
  to: number;
  step: number;
}

/**
 * A channel's week from the series read. It was on air while its platform said it was live; where the platform says
 * nothing (an RTMP destination, or a Twitch channel nobody read), while any forward to it was connected.
 */
function weekOf(channel: WeekChannel, series: WeekMetricSeries[], range: WeekRange): ChannelWeek {
  const stepMs = range.step * 1000;
  const channelSubject = new Set([`channel:${channel.id}`]);
  const forwardSubjects = new Set(channel.forwardIds.map(forwardId => `forward:${forwardId}`));
  const platformLive = mergedPoints(series, channelSubject, CHANNEL_LIVE);
  const live = platformLive.size > 0 ? platformLive : mergedPoints(series, forwardSubjects, FORWARD_CONNECTED);
  const viewers = mergedPoints(series, channelSubject, CHANNEL_VIEWERS);

  const times = [...new Set([...live.keys(), ...viewers.keys()])].toSorted((a, b) => a - b);
  const buckets = times.map((at): WeekBucket => ({
    at,
    live: Math.min(Math.max(live.get(at)?.avg ?? 0, 0), 1),
    viewers: viewers.get(at)?.avg
  }));

  const latest = times.at(-1);
  const current = latest !== undefined && latest + stepMs + NOW_GRACE_MS >= range.to;
  const liveNow = current && (live.get(latest)?.last ?? 0) > 0;
  const peak = viewers.size > 0 ? Math.max(...[...viewers.values()].map(point => point.max)) : undefined;
  return {
    channel,
    buckets,
    onAirSeconds: onAirSecondsOf(buckets, range),
    peak,
    average: averageOf(buckets, peak),
    liveNow,
    viewersNow: liveNow ? viewers.get(latest)?.last : undefined
  };
}

function onAirSecondsOf(buckets: WeekBucket[], range: WeekRange): number {
  return buckets.reduce(
    (total, bucket) => total + bucket.live * Math.min(range.step, (range.to - bucket.at) / 1000),
    0
  );
}

/**
 * The mean that watched while on air. A platform counts nobody while a channel is off air, so a bucket's mean is its
 * mean on air times how much of it was on air: the means summed, over the time on air, is the mean while on air.
 */
function averageOf(buckets: WeekBucket[], peak: number | undefined): number | undefined {
  let watched = 0;
  let aired = 0;
  for (const bucket of buckets) {
    if (bucket.viewers === undefined || bucket.live === 0) continue;
    watched += bucket.viewers;
    aired += bucket.live;
  }
  if (aired === 0) return undefined;
  return Math.min(watched / aired, peak ?? Infinity);
}

function mergedPoints(series: WeekMetricSeries[], subjectIds: Set<string>, name: string): Map<number, MergedPoint> {
  const merged = new Map<number, MergedPoint>();
  const points = series
    .filter(candidate => candidate.name === name && subjectIds.has(candidate.subjectId))
    .flatMap(candidate => candidate.points);
  for (const point of points) {
    const at = Date.parse(point.at);
    merged.set(at, greaterOf(merged.get(at) ?? NO_POINT, point));
  }
  return merged;
}

const NO_POINT: MergedPoint = { avg: 0, max: 0, last: 0 };

function greaterOf(one: MergedPoint, other: MergedPoint): MergedPoint {
  return {
    avg: Math.max(one.avg, other.avg),
    max: Math.max(one.max, other.max),
    last: Math.max(one.last, other.last)
  };
}

export interface WeekDay {
  label: string;
  /** Where it starts and ends within the week, from 0 to 1. */
  start: number;
  end: number;
}

const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const momentFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });

/** The days the span covers, in the browser's time zone: the first and last are part days. */
export function weekDaysOf(from: number, to: number): WeekDay[] {
  const days: WeekDay[] = [];
  let start = from;
  while (start < to) {
    const midnight = new Date(start);
    midnight.setHours(24, 0, 0, 0);
    const end = Math.min(midnight.getTime(), to);
    days.push({
      label: weekdayFormat.format(start),
      start: (start - from) / (to - from),
      end: (end - from) / (to - from)
    });
    start = end;
  }
  return days;
}

/** A moment of the week: "Tue 14:30". */
export function formatMoment(at: number): string {
  return momentFormat.format(at);
}

/** Time on air, in hours and minutes however long: "31h 20m", "42m"; past a hundred hours, the hours alone. */
export function formatOnAir(totalSeconds: number): string {
  const minutes = Math.round(totalSeconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes}m`;
  if (hours >= 100 || minutes % 60 === 0) return `${hours}h`;
  return `${hours}h ${minutes % 60}m`;
}

const countFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

export function formatViewers(viewers: number): string {
  return countFormat.format(Math.round(viewers));
}

/** A run of the sparkline: a stretch on air, or of viewers, with no gap in it. */
export interface WeekRun {
  start: number;
  end: number;
  values: number[];
}

/**
 * The stretches of the week's buckets that `valueOf` gives a value for, each unbroken: a bucket nothing was reported
 * in, or that has no value, ends one.
 */
export function weekRunsOf(
  weeks: ChannelWeeks,
  buckets: WeekBucket[],
  valueOf: (bucket: WeekBucket) => number | undefined
): WeekRun[] {
  const stepMs = weeks.step * 1000;
  const span = weeks.to - weeks.from;
  const runs: WeekRun[] = [];
  let open: WeekRun | undefined = undefined;
  let previous: number | undefined = undefined;
  for (const bucket of buckets) {
    const value = valueOf(bucket);
    if (value === undefined) {
      open = undefined;
      continue;
    }
    const end = Math.min((bucket.at + stepMs - weeks.from) / span, 1);
    if (open !== undefined && previous !== undefined && bucket.at - previous === stepMs) {
      open.values.push(value);
      open.end = end;
    } else {
      open = { start: Math.max((bucket.at - weeks.from) / span, 0), end, values: [value] };
      runs.push(open);
    }
    previous = bucket.at;
  }
  return runs;
}

/** The bucket a moment of the week falls in, if anything was reported in it. */
export function bucketAt(weeks: ChannelWeeks, buckets: WeekBucket[], at: number): WeekBucket | undefined {
  const stepMs = weeks.step * 1000;
  return buckets.find(bucket => bucket.at <= at && at < bucket.at + stepMs);
}
