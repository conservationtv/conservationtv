import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  CameraCreateParams,
  CameraUpdateParams,
  PresetCreateParams,
  PresetDeleteParams,
  PresetUpdateParams,
  ThumbnailDeleteParams,
  ThumbnailSetParams
} from '@conservationtv/studio-sdk';

import { api } from '@/lib/api';

export const cameraListQueryOptions = (organisationId: string) =>
  queryOptions({
    queryKey: ['cameras', organisationId, 'list'] as const,
    queryFn: async () => {
      const result = await api.organisations.cameras.list.v2({ id: organisationId });
      if (result instanceof Error) throw result;
      return result.cameras;
    }
  });

export function useCreateCamera(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (camera: Omit<CameraCreateParams, 'id'>) => {
      const result = await api.organisations.cameras.create.v2({ id: organisationId, ...camera });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['cameras', organisationId] }),
        client.invalidateQueries({ queryKey: ['devices', organisationId] }),
        client.invalidateQueries({ queryKey: ['streams', organisationId] })
      ])
  });
}

export function useUpdateCamera(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (changes: Omit<CameraUpdateParams, 'id'>) => {
      const result = await api.organisations.cameras.update.v2({ id: organisationId, ...changes });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['cameras', organisationId] })
  });
}

/** Remove a camera, with its device and the streams that come from it. */
export function useDeleteCamera(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (cameraId: string) => {
      const result = await api.organisations.cameras.delete.v1({ id: organisationId, cameraId });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['cameras', organisationId] });
      void client.invalidateQueries({ queryKey: ['devices', organisationId] });
      void client.invalidateQueries({ queryKey: ['streams', organisationId] });
    }
  });
}

/** Save a position of a camera under a name. Refused when the camera already has a preset of that name. */
export function useCreatePreset(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (preset: Omit<PresetCreateParams, 'id'>) => {
      const result = await api.organisations.cameras.presets.create.v1({ id: organisationId, ...preset });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['cameras', organisationId] })
  });
}

export function useUpdatePreset(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (changes: Omit<PresetUpdateParams, 'id'>) => {
      const result = await api.organisations.cameras.presets.update.v1({ id: organisationId, ...changes });
      if (result instanceof Error) throw result;
      return result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['cameras', organisationId] })
  });
}

export function useDeletePreset(organisationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (preset: Omit<PresetDeleteParams, 'id'>) => {
      const result = await api.organisations.cameras.presets.delete.v1({ id: organisationId, ...preset });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['cameras', organisationId] })
  });
}

/**
 * The key of what is done to a camera's presets without a dialog to say how it went: going to one, and keeping or
 * removing one's picture. Whatever shows the presets reads the last of them from the mutation cache, and says so
 * when it failed.
 */
export const presetActionMutationKey = (organisationId: string, cameraId: string) =>
  ['cameras', organisationId, 'preset-actions', cameraId] as const;

/** A picture to keep as a preset's thumbnail: its type, and its bytes as base64. */
export type PresetPicture = Pick<ThumbnailSetParams, 'contentType' | 'data'>;

/** A preset, and how to take the picture to keep for it. */
export interface PresetPictureCapture {
  presetId: string;
  /** Takes the picture, or says there is none to take (null). It may throw, where the picture can't be read. */
  capture: () => PresetPicture | null;
}

/**
 * Keep a picture as a preset's thumbnail, taken as this runs. Where there is no picture to take the preset is left
 * without one, which is not a failure; a picture that can't be taken or kept is one, said in a line of its own, since
 * the preset itself is already saved.
 */
export function useKeepPresetPicture(organisationId: string, cameraId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: presetActionMutationKey(organisationId, cameraId),
    mutationFn: async ({ presetId, capture }: PresetPictureCapture) => {
      try {
        const picture = capture();
        if (picture === null) return null;
        const result = await api.organisations.cameras.presets.thumbnail.set.v1({
          id: organisationId,
          cameraId,
          presetId,
          ...picture
        });
        if (result instanceof Error) throw result;
        return result;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`The preset is saved, but without a picture: ${reason}`, { cause: error });
      }
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['cameras', organisationId] })
  });
}

/** Remove a preset's thumbnail, leaving the preset. */
export function useRemovePresetPicture(organisationId: string, cameraId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: presetActionMutationKey(organisationId, cameraId),
    mutationFn: async (presetId: ThumbnailDeleteParams['presetId']) => {
      const result = await api.organisations.cameras.presets.thumbnail.delete.v1({
        id: organisationId,
        cameraId,
        presetId
      });
      if (result instanceof Error) throw result;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['cameras', organisationId] })
  });
}
