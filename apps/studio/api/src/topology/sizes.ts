import { cameraShortSides, type CameraSettings } from '@conservationtv/cameras';
import type { Protocol } from '@conservationtv/protocols';
import { z } from 'zod';

// The smaller pictures an exposure carries beside its source's own (docs/shows.md, Sizes): chosen per exposure, from
// Go live's ladder, each by its shorter side, as readers find them in its catalog (`video/360p`). None, the default,
// and it carries the one picture its source gives. A size its source is no larger than, or one too close to a larger
// picture to tell apart, is left out by the publisher, so what is chosen is what readers may get at most.
//
// Only a MoQ broadcast carries several pictures, in its catalog. A delivery by a path protocol (RTSP, RTMP, SRT,
// WebRTC) carries one, so only an exposure at a gateway published to by MoQ takes sizes.
//
// A size is the camera's own encode where its driver can make it, pulled beside the camera's picture into the one
// broadcast readers watch (`<delivery>/live.hang`); the rest are made sizes, made apart from it by upstream's
// `moq transcode` on the agent sending it, while they are watched, and published beside it as
// `<delivery>/live.hang/transcode.hang`, whose catalog also refers to every picture of the camera's. The transcoder
// compares a size only with the one picture it decodes, never every picture the camera gives, so a size the camera
// gives is never made: it would be in that catalog twice.

/** The sizes an exposure may carry, largest first: the shorter side of each. */
export const EXPOSURE_SIZES = [1080, 720, 540, 360] as const;
export type ExposureSize = (typeof EXPOSURE_SIZES)[number];

/** The sizes an exposure carries beside its source's picture, each once, in any order: stored largest first. */
export const ExposureSizesSchema = z
  .array(z.literal(EXPOSURE_SIZES))
  .max(EXPOSURE_SIZES.length)
  .refine(sizes => new Set(sizes).size === sizes.length, 'Each size once')
  .transform(sizes => [...sizes].sort((a, b) => b - a))
  .describe(
    "The smaller pictures it carries beside its source's own, each by its shorter side: made by the camera where it can, otherwise by the agent sending it. Only an exposure at a gateway published to by MoQ carries them (`sizes_not_carried`). One its source is no larger than is left out. Empty, the default, for the source's picture alone."
  );
export type ExposureSizes = z.output<typeof ExposureSizesSchema>;

/** Whether a gateway published to by `accepts` carries sizes: only by MoQ, whose catalog lists several pictures. */
export function takesSizes(accepts: readonly Protocol[]): boolean {
  return accepts.length > 0 && accepts.every(protocol => protocol === 'moq');
}

/**
 * The sizes of `sizes` that are made (by `moq transcode`), not given by the camera the exposure's picture comes from:
 * each the camera encodes itself is left out, its own picture's included (`cameraShortSides`). Every size is made for
 * an exposure whose picture comes from no camera (a pushed stream), or from one whose sizes are not known. As the agent
 * sending it splits them (apps/agent/core, gateway/streams/sizes.ts).
 */
export function madeSizes(sizes: readonly number[], camera: CameraSettings | undefined): number[] {
  const given = new Set(camera === undefined ? [] : cameraShortSides(camera));
  return sizes.filter(size => !given.has(size));
}
