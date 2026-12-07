import { z } from 'zod';

/** How a camera is reached. Kept encrypted, and never returned. */
export const CameraCredentialsSchema = z
  .strictObject({ username: z.string().min(1).max(120), password: z.string().max(256) })
  .describe('How to authenticate to the camera. Write-only: never returned.');
export type CameraCredentials = z.output<typeof CameraCredentialsSchema>;

const ResolutionSchema = z.string().regex(/^\d{2,5}x\d{2,5}$/u, 'A resolution, such as `1280x720`');
export type Resolution = z.output<typeof ResolutionSchema>;

/** An Axis camera, whose RTSP server produces any resolution and bitrate it supports, per request. */
const AxisSettingsSchema = z.strictObject({
  driver: z.literal('axis'),
  host: z.url(),
  /**
   * Its RTSP server's port (VAPIX `Network.RTSP.Port`), set apart from the web server's on a camera. Default 554.
   */
  rtspPort: z.int().min(1).max(65_535).optional(),
  /** The resolutions it streams, as VAPIX lists them (`Properties.Image.Resolution`). */
  resolutions: z.array(ResolutionSchema).min(1)
});
export type AxisSettings = z.output<typeof AxisSettingsSchema>;

const RtspSettingsSchema = z.strictObject({
  driver: z.literal('rtsp'),
  url: z.url()
});
export type RtspSettings = z.output<typeof RtspSettingsSchema>;

export const CameraSettingsSchema = z
  .discriminatedUnion('driver', [AxisSettingsSchema, RtspSettingsSchema])
  .describe('What the camera is registered with: its `driver`, and what that driver reads.');
export type CameraSettings = z.output<typeof CameraSettingsSchema>;
