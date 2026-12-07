import { queryOptions, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type {
  ControlUpdateParams,
  ShowCreateParams,
  ShowGetOutput,
  ShowListOutput,
  ShowUpdateParams,
  StreamMixParams
} from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';

/** A show as the organisation's list has it: how it is operated, and the outputs following it, without its lineup. */
export type ListedShow = ShowListOutput['shows'][number];

/** A show as it is read on its own: how it is operated, the outputs following it, and its lineup. */
export type OperatedShow = ShowGetOutput;

/**
 * A stream in the show's lineup, as the show has it: at its `position` (from 1; the first
 * `slots` are on screen), or skipped while its camera is locked (`absence`), and how the show mixes its sound.
 */
export type LineupStream = OperatedShow['lineup'][number];

/** What operating a show changes: its layout, its own mix, its takeover. Only the fields given change. */
export type ShowControls = Omit<ControlUpdateParams, 'id' | 'showId'>;

export type StreamMix = Omit<StreamMixParams, 'id' | 'showId'>;

export interface LineupSwap {
  a: string;
  b: string;
}

export type AddableStream = OperatedShow['addable'][number];

/** The organisation's shows, oldest first, each with the outputs following it. */
export const showListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['shows', organisationId, 'list'] as const,
    queryFn: async () => {
      const result = await api.organisations.shows.list.v2({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.shows;
    }
  });

/**
 * One show with its lineup, as its controls read it. Read again whenever anyone operates it from here, whenever its
 * broadcast is composed again (src/components/shows/broadcast-stage.tsx), and every half minute besides, since a
 * camera locked off screen changes the lineup without changing what is on screen.
 */
export const showQueryOptions = (organisationId: string, showId: string) =>
  queryOptions({
    queryKey: ['shows', organisationId, 'get', showId] as const,
    queryFn: async ({ client, queryKey }) => {
      const asked = Date.now();
      const result = await api.organisations.shows.get.v2({ id: organisationId, showId });
      if (result instanceof Error) throw result;
      if (unansweredSince(client, organisationId, showId, asked)) {
        return client.getQueryData<OperatedShow>(queryKey) ?? result;
      }
      return result;
    },
    refetchInterval: 30_000
  });

/** What every operation of one show is keyed by, so a read of it waits until the last of them has settled. */
export const showOperationMutationKey = (organisationId: string, showId: string) =>
  ['shows', organisationId, 'operate', showId] as const;

interface ShowRollback {
  previous: OperatedShow | undefined;
  answeredAt?: number;
}

function answered(rollback: ShowRollback | undefined) {
  if (rollback) rollback.answeredAt = Date.now();
}

function unansweredSince(client: QueryClient, organisationId: string, showId: string, time: number): boolean {
  const operations = client.getMutationCache().findAll({
    mutationKey: showOperationMutationKey(organisationId, showId),
    status: 'pending'
  });
  return operations.some(operation => {
    // SAFETY: every operation under the show's key keeps a `ShowRollback` (or nothing yet) as its context.
    const rollback = operation.state.context as ShowRollback | undefined;
    return rollback?.answeredAt === undefined || rollback.answeredAt > time;
  });
}

async function changeOptimistically(
  client: QueryClient,
  organisationId: string,
  showId: string,
  change: (show: OperatedShow) => OperatedShow
): Promise<ShowRollback> {
  const key = showQueryOptions(organisationId, showId).queryKey;
  await client.cancelQueries({ queryKey: key });
  const previous = client.getQueryData(key);
  if (previous) client.setQueryData(key, change(previous));
  return { previous };
}

function rollBack(client: QueryClient, organisationId: string, showId: string, rollback: ShowRollback | undefined) {
  if (!rollback?.previous) return;
  client.setQueryData(showQueryOptions(organisationId, showId).queryKey, rollback.previous);
}

async function readAgainWhenSettled(client: QueryClient, organisationId: string, showId: string) {
  if (client.isMutating({ mutationKey: showOperationMutationKey(organisationId, showId) }) > 1) return;
  await client.invalidateQueries({ queryKey: ['shows', organisationId] });
}

export function useUpdateShowControls(organisationId: string, showId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: showOperationMutationKey(organisationId, showId),
    mutationFn: async (controls: ShowControls) => {
      const result = await api.organisations.shows.controls.update.v1({ id: organisationId, showId, ...controls });
      if (result instanceof Error) throw result;
      return result;
    },
    onMutate: controls => changeOptimistically(client, organisationId, showId, show => controlled(show, controls)),
    onSuccess: (_result, _controls, rollback) => answered(rollback),
    onError: (_error, _controls, rollback) => {
      answered(rollback);
      rollBack(client, organisationId, showId, rollback);
    },
    onSettled: () => readAgainWhenSettled(client, organisationId, showId)
  });
}

/**
 * A show with controls changed as the API changes them: disarming ends a live takeover. How another stream armed is
 * mixed is not known until the show is read again.
 */
function controlled(show: OperatedShow, controls: ShowControls): OperatedShow {
  const next = { ...show, ...controls };
  const takeoverMix = next.takeoverMix?.streamId === next.takeoverStreamId ? next.takeoverMix : null;
  return next.takeoverStreamId === null ? { ...next, takeoverLive: false, takeoverMix } : { ...next, takeoverMix };
}

export function useSwapLineup(organisationId: string, showId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: showOperationMutationKey(organisationId, showId),
    mutationFn: async ({ a, b }: LineupSwap) => {
      const result = await api.organisations.shows.lineup.swap.v1({
        id: organisationId,
        showId,
        a: { streamId: a },
        b: { streamId: b }
      });
      if (result instanceof Error) throw result;
      return result;
    },
    onMutate: ({ a, b }) =>
      changeOptimistically(client, organisationId, showId, show => ({ ...show, lineup: swapped(show.lineup, a, b) })),
    onSuccess: (_result, _swap, rollback) => answered(rollback),
    onError: (_error, _swap, rollback) => {
      answered(rollback);
      rollBack(client, organisationId, showId, rollback);
    },
    onSettled: () => readAgainWhenSettled(client, organisationId, showId)
  });
}

/**
 * Add a stream to the end of the show's lineup, by ID: on screen at once if a slot is free. Any member; shown as the
 * API answers, since where it lands depends on the lineup as the API has it.
 */
export function useAddToLineup(organisationId: string, showId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: showOperationMutationKey(organisationId, showId),
    mutationFn: async (streamId: string) => {
      const result = await api.organisations.shows.lineup.add.v1({ id: organisationId, showId, streamId });
      if (result instanceof Error) throw result;
      return result;
    },
    onSettled: () => readAgainWhenSettled(client, organisationId, showId)
  });
}

/** Take a stream out of the show's lineup, by ID: the rest move up. Any member; shown at once. */
export function useRemoveFromLineup(organisationId: string, showId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: showOperationMutationKey(organisationId, showId),
    mutationFn: async (streamId: string) => {
      const result = await api.organisations.shows.lineup.remove.v1({
        id: organisationId,
        showId,
        stream: { streamId }
      });
      if (result instanceof Error) throw result;
      return result;
    },
    onMutate: streamId =>
      changeOptimistically(client, organisationId, showId, show => ({
        ...show,
        lineup: without(show.lineup, streamId)
      })),
    onSuccess: (_result, _streamId, rollback) => answered(rollback),
    onError: (_error, _streamId, rollback) => {
      answered(rollback);
      rollBack(client, organisationId, showId, rollback);
    },
    onSettled: () => readAgainWhenSettled(client, organisationId, showId)
  });
}

function without(lineup: LineupStream[], streamId: string): LineupStream[] {
  let position = 0;
  return lineup
    .filter(stream => stream.streamId !== streamId)
    .map(stream => (stream.position === null ? stream : { ...stream, position: ++position }));
}

function swapped(lineup: LineupStream[], a: string, b: string): LineupStream[] {
  const first = lineup.find(stream => stream.streamId === a)?.position ?? null;
  const second = lineup.find(stream => stream.streamId === b)?.position ?? null;
  if (first === null || second === null) return lineup;
  const exchanged = lineup.map(stream => {
    if (stream.streamId === a) return { ...stream, position: second };
    if (stream.streamId === b) return { ...stream, position: first };
    return stream;
  });
  const placed = exchanged.filter(stream => stream.position !== null);
  const absent = exchanged.filter(stream => stream.position === null);
  placed.sort((x, y) => (x.position ?? 0) - (y.position ?? 0));
  return [...placed, ...absent];
}

export function useMixShowStream(organisationId: string, showId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: showOperationMutationKey(organisationId, showId),
    mutationFn: async (mix: StreamMix) => {
      const result = await api.organisations.shows.streams.mix.v1({ id: organisationId, showId, ...mix });
      if (result instanceof Error) throw result;
      return result;
    },
    onMutate: ({ streamId, ...mix }) =>
      changeOptimistically(client, organisationId, showId, show => ({
        ...show,
        lineup: show.lineup.map(stream => (stream.streamId === streamId ? { ...stream, ...mix } : stream)),
        takeoverMix: show.takeoverMix?.streamId === streamId ? { ...show.takeoverMix, ...mix } : show.takeoverMix
      })),
    onSuccess: (_result, _mix, rollback) => answered(rollback),
    onError: (_error, _mix, rollback) => {
      answered(rollback);
      rollBack(client, organisationId, showId, rollback);
    },
    onSettled: () => readAgainWhenSettled(client, organisationId, showId)
  });
}

export function useCreateShow(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (show: Omit<ShowCreateParams, 'id'>) => {
      const result = await api.organisations.shows.create.v1({ id: organisationId, ...show });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['shows', organisationId] })
  });
}

export function useUpdateShow(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (changes: Omit<ShowUpdateParams, 'id'>) => {
      const result = await api.organisations.shows.update.v1({ id: organisationId, ...changes });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['shows', organisationId] })
  });
}

export function useDeleteShow(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (showId: string) => {
      const result = await api.organisations.shows.delete.v1({ id: organisationId, showId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['shows', organisationId] });
      void client.invalidateQueries({ queryKey: ['outputs', organisationId] });
    }
  });
}
