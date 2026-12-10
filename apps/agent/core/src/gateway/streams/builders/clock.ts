import { cameraHostOf } from '../../../cameras/clock.ts';
import type { MediamtxPaths } from '../paths.ts';

// Which clock a path's frames carry (MediaMTX's `useAbsoluteTimestamp`): by default, when each reached MediaMTX, one
// clock for every camera on the agent, late by each camera's own latency; for a camera whose clock is trusted
// (cameras/clock.ts), when the camera says it captured it, from its RTCP sender reports. MediaMTX's own RTSP server
// sends the same time on in its sender reports, so a path read from another of its paths takes it on too, and the
// publisher's `import rtsp` maps it into the broadcast's catalog clock (`sync.clock`). Set only when true, so the
// config of an untrusted camera's paths is as it always was.

/** Whether a path pulling `url` passes on its camera's capture times: only while that camera's clock is trusted. */
export function absoluteTimestamps(url: string | undefined, trusted: ReadonlySet<string> | undefined) {
  if (url === undefined || trusted === undefined) return {};
  const host = cameraHostOf(url);
  return host !== undefined && trusted.has(host) ? { useAbsoluteTimestamp: true } : {};
}

/**
 * The URL the picture of one of `paths` is pulled from at the start of its chain: its own source's, or that of the path
 * it is read from, and so on. None for a pushed path, or one whose chain loops or leaves `paths`.
 */
export function originUrl(paths: MediamtxPaths, name: string, seen = new Set<string>()): string | undefined {
  const path = paths.find(candidate => candidate.name === name);
  if (path?.source === undefined || seen.has(name)) return undefined;
  if ('url' in path.source) return path.source.url;
  return originUrl(paths, path.source.path, seen.add(name));
}
