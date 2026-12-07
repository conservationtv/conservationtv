import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type { Channel } from '@conservationtv/studio-sdk';

import type { RtmpChannel } from '@/forms/schemas';
import { api } from '@/lib/api';

export const channelListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['channels', organisationId, 'list'] as const,
    queryFn: async () => {
      const result = await api.organisations.channels.list.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      return result;
    }
  });

const CHANNEL_LIVE = 'channel.live';
const CHANNEL_VIEWERS = 'channel.viewers';

const PLATFORM_STATE_WINDOW_MS = 5 * 60_000;
const PLATFORM_STATE_STEP_SECONDS = 60;

/** What a channel's platform last said of it, as an output reported it. */
export interface ChannelPlatformState {
  live: boolean;
  viewers: number | undefined;
  at: string;
}

/**
 * What the platforms of the given channels last said of them, by channel ID, as the outputs forwarded to them reported
 * it: whether each is live, and its viewers. One read across every channel's subject; a channel nobody reported about
 * in the last few minutes is absent. Read again every minute, as the outputs report.
 */
export const channelPlatformStateQueryOptions = (organisationId: string, channelIds: string[]) =>
  queryOptions({
    queryKey: ['channels', organisationId, 'platform-state', channelIds] as const,
    queryFn: async () => {
      if (channelIds.length === 0) return new Map<string, ChannelPlatformState>();
      const to = Date.now();
      const result = await api.organisations.subjects.metrics.query.v1({
        id: organisationId,
        subjectIds: channelIds.map(channelId => `channel:${channelId}`),
        names: [CHANNEL_LIVE, CHANNEL_VIEWERS],
        from: new Date(to - PLATFORM_STATE_WINDOW_MS).toISOString(),
        to: new Date(to).toISOString(),
        step: PLATFORM_STATE_STEP_SECONDS
      });
      if (result instanceof Error) throw result;
      return platformStatesOf(result.series, channelIds);
    },
    refetchInterval: 60_000
  });

interface MetricPoint {
  at: string;
  last: number;
}

interface MetricSeries {
  subjectId: string;
  name: string;
  points: MetricPoint[];
}

function platformStatesOf(series: MetricSeries[], channelIds: string[]): Map<string, ChannelPlatformState> {
  const states = new Map<string, ChannelPlatformState>();
  for (const channelId of channelIds) {
    const subjectId = `channel:${channelId}`;
    const live = latestOf(series, subjectId, CHANNEL_LIVE);
    if (live === undefined) continue;
    const viewers = latestOf(series, subjectId, CHANNEL_VIEWERS);
    states.set(channelId, { live: live.last > 0, viewers: viewers?.last, at: live.at });
  }
  return states;
}

/**
 * The latest point of the metric about the subject, whichever reporter reported it: an output replaced since may have
 * a series of its own. The API writes every bucket's time alike, as ISO 8601 in UTC, so later is greater.
 */
function latestOf(series: MetricSeries[], subjectId: string, name: string): MetricPoint | undefined {
  let latest: MetricPoint | undefined = undefined;
  for (const candidate of series) {
    if (candidate.subjectId !== subjectId || candidate.name !== name) continue;
    for (const point of candidate.points) if (latest === undefined || point.at > latest.at) latest = point;
  }
  return latest;
}

export function useCreateRtmpChannel(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (channel: RtmpChannel): Promise<Channel> => {
      const result = await api.organisations.channels.create.v1({ id: organisationId, ...channel });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['channels', organisationId] })
  });
}

/** Remove a channel, and its stream key with it. Every output's forward to it goes too. */
export function useDeleteChannel(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (channelId: string) => {
      const result = await api.organisations.channels.delete.v1({ id: organisationId, channelId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['channels', organisationId] }),
        client.invalidateQueries({ queryKey: ['outputs', organisationId] })
      ])
  });
}

/**
 * Leave for Twitch to approve the studio reading the channel's stream key. Twitch returns to the API, which connects
 * the channel and comes back to the channels page.
 */
export function useConnectTwitch(organisationId: string) {
  return useMutation({
    mutationFn: async () => {
      const result = await api.organisations.channels.twitch.authorize.v1({ id: organisationId });
      if (result instanceof Error) throw result;
      window.location.assign(result.url);
    }
  });
}

// A week of the channels' audience: what their platforms said of them, and whether each output's forward to them was
// connected (`forward:<forwardId>`, @conservationtv/reports). Points are kept indefinitely, and one read returns at
// most 1000 buckets, so a week is read in quarter hours (672 buckets).
const FORWARD_CONNECTED = 'forward.connected';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEK_STEP_SECONDS = 15 * 60;
const MAX_SUBJECTS = 100;

/** A bucket of a metric series, as `metrics.query` returns it, as far as a week reads it. */
export interface WeekMetricPoint {
  at: string;
  avg: number;
  max: number;
  last: number;
}

export interface WeekMetricSeries {
  subjectId: string;
  name: string;
  points: WeekMetricPoint[];
}

/** A week's read: the span, in milliseconds, its buckets' seconds, as the API bucketed them, and the series. */
export interface ChannelWeekRead {
  from: number;
  to: number;
  step: number;
  series: WeekMetricSeries[];
}

/**
 * The last seven days of `channel.live`, `channel.viewers` and `forward.connected` about the given subjects
 * (`channel:<id>`, `forward:<id>`), in quarter hours, a read per hundred subjects. Read again every five minutes while
 * shown: a week moves slowly.
 */
export const channelWeekQueryOptions = (organisationId: string, subjectIds: string[]) =>
  queryOptions({
    queryKey: ['channels', organisationId, 'week', subjectIds] as const,
    queryFn: async (): Promise<ChannelWeekRead> => {
      const stepMs = WEEK_STEP_SECONDS * 1000;
      const to = Date.now();
      const from = Math.floor((to - WEEK_MS) / stepMs) * stepMs;
      const series: WeekMetricSeries[] = [];
      let step = WEEK_STEP_SECONDS;
      for (let start = 0; start < subjectIds.length; start += MAX_SUBJECTS) {
        const result = await api.organisations.subjects.metrics.query.v1({
          id: organisationId,
          subjectIds: subjectIds.slice(start, start + MAX_SUBJECTS),
          names: [CHANNEL_LIVE, CHANNEL_VIEWERS, FORWARD_CONNECTED],
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          step: WEEK_STEP_SECONDS
        });
        if (result instanceof Error) throw result;
        series.push(...result.series);
        step = Math.max(step, result.step);
      }
      return { from, to, step, series };
    },
    staleTime: 60_000,
    refetchInterval: 5 * 60_000
  });
