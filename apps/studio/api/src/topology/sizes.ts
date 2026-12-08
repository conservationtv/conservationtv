import type { Protocol } from '@conservationtv/protocols';
import { z } from 'zod';

// The smaller pictures an exposure carries beside its source's own (docs/shows.md, Sizes): chosen per exposure, from
// Go live's ladder, each by its shorter side, as readers find them in its catalog (`video/360p`). None, the default,
// and it carries the one picture its source gives. A size its source is no larger than, or one too close to a larger
// picture to tell apart, is left out by the publisher, so what is chosen is what readers may get at most.
//
// Only a MoQ broadcast carries several pictures, in its catalog. A delivery by a path protocol (RTSP, RTMP, SRT,
// WebRTC) carries one, so only an exposure at a gateway published to by MoQ takes sizes.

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
