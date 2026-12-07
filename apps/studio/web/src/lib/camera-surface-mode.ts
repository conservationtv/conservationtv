import { z } from 'zod';

const STORAGE_KEY = 'studio.camera-surface-mode';

export const CameraSurfaceModeSchema = z.enum(['steer', 'point', 'box', 'off']);
export type CameraSurfaceMode = z.output<typeof CameraSurfaceModeSchema>;

/** Read the preference; none kept, or one this app doesn't know, is steering. */
export function readCameraSurfaceMode(): CameraSurfaceMode {
  try {
    return CameraSurfaceModeSchema.parse(localStorage.getItem(STORAGE_KEY));
  } catch {
    return 'steer';
  }
}

export function writeCameraSurfaceMode(mode: CameraSurfaceMode): void {
  localStorage.setItem(STORAGE_KEY, mode);
}
