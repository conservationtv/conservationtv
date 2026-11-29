import { MediamtxConfigBuilder } from '@conservationtv/mediamtx';
import type { MediamtxListening, MediamtxServing } from '../config.ts';

/** The path MediaMTX forwards an exposure from: its name says whose it is, and nobody else reads it. */
export const forwardPath = (exposureId: string) => `_forward/${exposureId}`;

/**
 * Each forward (config.ts), on a path of its own: pulling the exposure's path from this MediaMTX over RTSP
 * (`reach.rtsp`), as a reader on the same machine, which needs no token (auth.ts), always rather than on demand, and
 * pushing what it gets, as it is, to the gateway by MediaMTX's own `forward`. MediaMTX retries both by itself. Its own
 * path, rather than a `forward` on the exposure's, so a forward coming, going or given new credentials leaves the
 * exposure's path, and its readers, as they are: a pushed path's encoder is never cut off by one.
 */
export const forwards = new MediamtxConfigBuilder<MediamtxListening & MediamtxServing>((serving, config) => {
  const { rtsp } = serving.reach;
  for (const forward of serving.forwards ?? []) {
    const { dest, whipBearerToken } = forward;
    config.paths[forwardPath(forward.exposureId)] = {
      source: `${rtsp}/${forward.path}`,
      sourceOnDemand: false,
      rtspTransport: 'tcp',
      forward: [whipBearerToken === undefined ? { dest } : { dest, whipBearerToken }]
    };
  }
});
