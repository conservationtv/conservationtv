import { queryOptions, useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { HttpError, type OutputCreateParams, type OutputUpdateParams } from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';
import {
  moqReadOf,
  protocolReadOf,
  readRefetchInterval,
  readStaleTime,
  type MoqRead,
  type ProtocolRead
} from '@/queries/streams';

/** The organisation's outputs, oldest first, each with its device (null for none), forwards, previews and recorders. */
export const outputListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['outputs', organisationId, 'list'] as const,
    queryFn: async () => {
      const result = await api.organisations.outputs.list.v2({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.outputs;
    }
  });

/**
 * How something outside the studio drives an output's OBS, as its agent last reported it: obs-websocket's port and
 * password, the scene collection OBS runs, and where OBS reads an exposure. Administrators only. Null where the API
 * has nothing to say: before the agent has reported, or for anyone but an administrator.
 */
export const outputControlQueryOptions = (organisationId: string, outputId: string) =>
  queryOptions({
    queryKey: ['outputs', organisationId, 'control', outputId] as const,
    queryFn: async () => {
      const result = await api.organisations.outputs.control.get.v1({ id: organisationId, outputId });
      if (result instanceof HttpError && result.status === 404) return null;
      if (result instanceof Error) throw result;
      return result;
    }
  });

/**
 * Where to watch an output's preview at conservation.tv over MoQ, with the short-lived credential that admits this
 * account, as a stream's delivery there is read (`moqReadQueryOptions`). A refusal comes back as its message, and it
 * is asked again a little before the credential expires.
 */
export const previewMoqReadQueryOptions = (organisationId: string, outputId: string, previewId: string) =>
  queryOptions<MoqRead, Error, MoqRead, QueryKey>({
    queryKey: ['outputs', organisationId, 'moq-read', outputId, previewId] as const,
    queryFn: async () =>
      moqReadOf(
        await api.organisations.outputs.previews.connect.v2({
          id: organisationId,
          outputId,
          previewId,
          action: 'read',
          protocol: 'moq'
        })
      ),
    staleTime: query => readStaleTime(query.state.data),
    refetchInterval: query => readRefetchInterval(query.state.data)
  });

export const previewReadQueryOptions = (
  organisationId: string,
  outputId: string,
  previewId: string,
  protocol: string
) =>
  queryOptions<ProtocolRead, Error, ProtocolRead, QueryKey>({
    queryKey: ['outputs', organisationId, 'read', outputId, previewId, protocol] as const,
    queryFn: async () =>
      protocolReadOf(
        await api.organisations.outputs.previews.connect.v2({
          id: organisationId,
          outputId,
          previewId,
          action: 'read',
          protocol
        })
      ),
    staleTime: query => readStaleTime(query.state.data),
    refetchInterval: query => readRefetchInterval(query.state.data)
  });

export function useCreateOutput(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (output: Omit<OutputCreateParams, 'id'>) => {
      const result = await api.organisations.outputs.create.v2({ id: organisationId, ...output });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['outputs', organisationId] }),
        client.invalidateQueries({ queryKey: ['shows', organisationId] })
      ])
  });
}

export function useUpdateOutput(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (changes: Omit<OutputUpdateParams, 'id'>) => {
      const result = await api.organisations.outputs.update.v2({ id: organisationId, ...changes });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['outputs', organisationId] }),
        client.invalidateQueries({ queryKey: ['shows', organisationId] })
      ])
  });
}

/** Delete an output, with its device, forwards, previews and recorders: its agent stops running OBS for it. */
export function useDeleteOutput(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (outputId: string) => {
      const result = await api.organisations.outputs.delete.v1({ id: organisationId, outputId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['outputs', organisationId] });
      void client.invalidateQueries({ queryKey: ['shows', organisationId] });
    }
  });
}

export interface OutputDeviceChoice {
  outputId: string;
  deviceId: string;
}

export function useSetOutputDevice(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ outputId, deviceId }: OutputDeviceChoice) => {
      const result = await api.organisations.outputs.setDevice.v1({ id: organisationId, outputId, deviceId });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['outputs', organisationId] }),
        client.invalidateQueries({ queryKey: ['shows', organisationId] })
      ])
  });
}

/** Leave an output with no agent: nothing sends it out until one is chosen again. */
export function useClearOutputDevice(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (outputId: string) => {
      const result = await api.organisations.outputs.deleteDevice.v1({ id: organisationId, outputId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['outputs', organisationId] }),
        client.invalidateQueries({ queryKey: ['shows', organisationId] })
      ])
  });
}

export interface NewForward {
  outputId: string;
  channelId: string;
}

/**
 * Send an output's programme to a channel, on from the start. Once per channel, and refused (409) while another output
 * sends to it: a channel is on for one output at a time.
 */
export function useCreateForward(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ outputId, channelId }: NewForward) => {
      const result = await api.organisations.outputs.forwards.create.v1({
        id: organisationId,
        outputId,
        channelId,
        enabled: true
      });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['outputs', organisationId] })
  });
}

/** A forward switched on or off. */
export interface ForwardSwitch {
  outputId: string;
  forwardId: string;
  enabled: boolean;
}

/**
 * Turn a forward on or off: one that is off isn't sent the programme, and the channel stays the output's. A channel is
 * on for one output at a time, so turning one on while another output's is on is refused (409).
 */
export function useUpdateForward(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ outputId, forwardId, enabled }: ForwardSwitch) => {
      const result = await api.organisations.outputs.forwards.update.v2({
        id: organisationId,
        outputId,
        forwardId,
        enabled
      });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['outputs', organisationId] })
  });
}

export interface OutputPartRemoval {
  outputId: string;
  partId: string;
}

/** Stop forwarding an output to a channel. The channel stays, for other outputs. */
export function useDeleteForward(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ outputId, partId }: OutputPartRemoval) => {
      const result = await api.organisations.outputs.forwards.delete.v1({
        id: organisationId,
        outputId,
        forwardId: partId
      });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['outputs', organisationId] })
  });
}

export interface OutputControlChannel {
  outputId: string;
  channelId: string;
}

/**
 * Have a Twitch channel's chat control an output's broadcast without the output streaming there. Once per channel;
 * refused for a channel that isn't Twitch or has no login.
 */
export function useCreateControlChannel(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ outputId, channelId }: OutputControlChannel) => {
      const result = await api.organisations.outputs.controlChannels.create.v1({
        id: organisationId,
        outputId,
        channelId
      });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['outputs', organisationId] })
  });
}

/** Stop a channel's chat controlling an output. A channel the output is forwarded to still controls it. */
export function useDeleteControlChannel(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ outputId, channelId }: OutputControlChannel) => {
      const result = await api.organisations.outputs.controlChannels.delete.v1({
        id: organisationId,
        outputId,
        channelId
      });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['outputs', organisationId] })
  });
}

export interface NewPreview {
  outputId: string;
  gatewayId: string;
}

export function useCreatePreview(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ outputId, gatewayId }: NewPreview) => {
      const result = await api.organisations.outputs.previews.create.v1({ id: organisationId, outputId, gatewayId });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['outputs', organisationId] })
  });
}

export function useDeletePreview(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ outputId, partId }: OutputPartRemoval) => {
      const result = await api.organisations.outputs.previews.delete.v1({
        id: organisationId,
        outputId,
        previewId: partId
      });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['outputs', organisationId] })
  });
}

/** Have OBS record an output's programme alongside streaming it, on its agent's machine. */
export function useCreateOutputRecorder(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (outputId: string) => {
      const result = await api.organisations.outputs.createRecorder.v1({ id: organisationId, outputId, kind: 'obs' });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['outputs', organisationId] })
  });
}

/** Stop recording an output. What OBS has recorded stays on its agent's machine. */
export function useDeleteOutputRecorder(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ outputId, partId }: OutputPartRemoval) => {
      const result = await api.organisations.outputs.deleteRecorder.v1({
        id: organisationId,
        outputId,
        recorderId: partId
      });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['outputs', organisationId] })
  });
}
