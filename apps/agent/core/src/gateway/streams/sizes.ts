import { cameraSizeOrigin, type CameraCredentials, type CameraSettings } from '@conservationtv/cameras';
import { z } from 'zod';

// The smaller pictures an exposure the agent sends by MoQ carries beside its source's own, which the studio API names
// on its duty by their shorter side (`sizes`, docs/shows.md, Sizes). Each is the camera's own encode where its driver
// can make that size (an Axis camera listing it among its resolutions): a path of this MediaMTX pulls it from the
// camera while it is read, and the publisher (the moq CLI, `import rtsp --camera-size`) reads that path over RTSP for
// as long as it runs, into the same broadcast. The rest (`transcoded`) are made apart from the publisher, by upstream's
// `moq transcode` decoding the source's picture and encoding each size only while it is watched.

/**
 * The most each size is encoded at, by its shorter side: about what Go live's ladder sends from a camera, but 360p,
 * the size for a small tile or a poor connection, held to 300 kb/s. A camera making the size is held to it as its
 * maximum (an Axis's `videomaxbitrate`).
 */
const BITRATES: ReadonlyMap<number, number> = new Map([
  [1080, 6_000_000],
  [720, 3_000_000],
  [540, 1_800_000],
  [360, 300_000]
]);

/** A size not in the table: in step with the pixels of 720p's. */
function bitrateOf(shortSide: number): number {
  return BITRATES.get(shortSide) ?? Math.round((3_000_000 * (shortSide / 720) ** 2) / 1000) * 1000;
}

export const CameraSizeSchema = z.strictObject({
  shortSide: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  bitrate: z.number().int().positive(),
  /** Where MediaMTX pulls it from, credentials included. */
  url: z.string().min(1)
});
export type CameraSize = z.output<typeof CameraSizeSchema>;

export const TranscodedSizeSchema = z.strictObject({
  shortSide: z.number().int().positive(),
  bitrate: z.number().int().positive()
});
export type TranscodedSize = z.output<typeof TranscodedSizeSchema>;

/** Each size an exposure carries beside its source's picture, by who makes it. */
export const SizesSchema = z.strictObject({
  camera: z.array(CameraSizeSchema),
  transcoded: z.array(TranscodedSizeSchema)
});
export type Sizes = z.output<typeof SizesSchema>;

/** The camera an exposure's picture comes from, as the configuration has it. */
export interface SourceCamera {
  settings: CameraSettings;
  credentials?: CameraCredentials;
}

/**
 * Who makes each of `sizes` (shorter sides) for an exposure whose picture comes from `camera`, if it comes from one:
 * the camera, where it can make the size, otherwise the publisher. None when `sizes` is empty.
 */
export function sizesOf(sizes: readonly number[], camera: SourceCamera | undefined): Sizes | undefined {
  if (sizes.length === 0) return undefined;
  const made: Sizes = { camera: [], transcoded: [] };
  for (const shortSide of sizes) {
    const bitrate = bitrateOf(shortSide);
    const own = camera && cameraSizeOrigin(camera.settings, camera.credentials, shortSide, bitrate / 1000);
    if (own === undefined) made.transcoded.push({ shortSide, bitrate });
    else made.camera.push({ shortSide, width: own.width, height: own.height, bitrate, url: own.url });
  }
  return made;
}

/** Where MediaMTX serves the size the camera makes for an exposure, beside the exposure's own path. */
export function cameraSizePath(exposureId: string, shortSide: number): string {
  return `${exposureId}/size-${shortSide}`;
}
