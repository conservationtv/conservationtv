import type { AxisSettings, CameraCredentials, CameraSettings, Resolution, RtspSettings } from './settings.ts';

// Where a camera's stream is pulled from, by its driver: the camera's own picture, which every driver has, and a
// smaller one where the camera can encode it itself. A delivery carries the camera's picture, and, where its protocol
// can, the smaller sizes chosen for it beside it (docs/shows.md, Sizes): the agent sending it pulls each from the
// camera where it can make that size (`cameraSizeOrigin`), and makes the rest itself. The agent that reaches the
// camera builds these from its settings and credentials; the studio API still does for agents built before they did.

/** A smaller picture than the camera's own: the largest it has within a width, at most a bitrate. */
export interface CameraRung {
  maxWidth: number;
  maxBitrateKbps: number;
}

/** The URL with the credentials as its userinfo, which RTSP clients such as MediaMTX read. */
function withCredentials(url: URL, credentials: CameraCredentials | undefined) {
  if (credentials === undefined) return url.href;
  url.username = credentials.username;
  url.password = credentials.password;
  return url.href;
}

/**
 * The largest of the camera's resolutions within the width, in the aspect ratio of its largest (Axis lists 4:3 and
 * 16:9 alike), or its smallest in that ratio when none is within it.
 */
function axisResolution(resolutions: Resolution[], maxWidth: number) {
  const matching = axisSizes(resolutions);
  const chosen = matching.find(size => size.width <= maxWidth) ?? matching.at(-1)!;
  return `${chosen.width}x${chosen.height}`;
}

/**
 * The camera's resolutions in the aspect ratio of its largest, largest first: only those, so a smaller picture is
 * never letterboxed apart from the camera's.
 */
function axisSizes(resolutions: Resolution[]) {
  const sizes = resolutions.map(resolution => {
    const [width = 0, height = 0] = resolution.split('x').map(Number);
    return { width, height };
  });
  const bySize = sizes.toSorted((a, b) => b.width - a.width);
  const largest = bySize[0]!;
  return bySize.filter(size => size.width * largest.height === largest.width * size.height);
}

/**
 * An Axis camera's stream: its own settings, in H.264, or a smaller encode it makes per request (VAPIX `resolution`,
 * `videomaxbitrate`). Audio is AAC, which RTMP carries to MoQ publishers, though MediaMTX's WebRTC cannot send it.
 */
function axisOrigin(settings: AxisSettings, credentials: CameraCredentials | undefined, rung?: CameraRung) {
  // Its RTSP server is on the same host, on its own port (554 unless set), under the same base path (a proxy may serve
  // several cameras, each under its own). Built anew: a web URL's scheme cannot become `rtsp:`.
  const host = new URL(settings.host);
  const base = host.pathname.replace(/\/+$/u, '');
  const url = new URL(`rtsp://${host.hostname}${base}/axis-media/media.amp`);
  if (settings.rtspPort !== undefined) url.port = String(settings.rtspPort);
  url.searchParams.set('videocodec', 'h264');
  url.searchParams.set('audiocodec', 'aac');
  if (rung !== undefined) {
    url.searchParams.set('resolution', axisResolution(settings.resolutions, rung.maxWidth));
    url.searchParams.set('videobitratemode', 'mbr');
    url.searchParams.set('videomaxbitrate', String(rung.maxBitrateKbps));
  }
  return withCredentials(url, credentials);
}

/** A plain RTSP camera's one stream, as it is. */
function rtspOrigin(settings: RtspSettings, credentials: CameraCredentials | undefined) {
  return withCredentials(new URL(settings.url), credentials);
}

/** Where to pull the camera's own picture from, credentials included. */
export function cameraOrigin(settings: CameraSettings, credentials: CameraCredentials | undefined): string {
  switch (settings.driver) {
    case 'axis':
      return axisOrigin(settings, credentials);
    case 'rtsp':
      return rtspOrigin(settings, credentials);
  }
}

/**
 * Where to pull a smaller picture the camera encodes itself, credentials included: `undefined` when it cannot, as a
 * plain RTSP camera, which has its one stream.
 */
export function cameraRungOrigin(
  settings: CameraSettings,
  credentials: CameraCredentials | undefined,
  rung: CameraRung
): string | undefined {
  switch (settings.driver) {
    case 'axis':
      return axisOrigin(settings, credentials, rung);
    case 'rtsp':
      return undefined;
  }
}

/**
 * The shorter sides of every picture the camera encodes itself, its own included, largest first: each a size
 * `cameraSizeOrigin` gives. None for a plain RTSP camera, whose one picture's size is not known until it is read.
 */
export function cameraShortSides(settings: CameraSettings): number[] {
  switch (settings.driver) {
    case 'axis':
      return [...new Set(axisSizes(settings.resolutions).map(({ width, height }) => Math.min(width, height)))];
    case 'rtsp':
      return [];
  }
}

/** A picture a camera encodes itself at a size asked for: how large it is, and where to pull it from. */
export interface CameraSize {
  width: number;
  height: number;
  /** Credentials included. */
  url: string;
}

/**
 * Where to pull a picture the camera encodes itself whose shorter side is `shortSide`, at most `maxBitrateKbps`, in
 * the aspect ratio of its largest, credentials included: `undefined` when it has no such resolution, or encodes no
 * picture but its own, as a plain RTSP camera.
 */
export function cameraSizeOrigin(
  settings: CameraSettings,
  credentials: CameraCredentials | undefined,
  shortSide: number,
  maxBitrateKbps: number
): CameraSize | undefined {
  switch (settings.driver) {
    case 'axis': {
      const size = axisSizes(settings.resolutions).find(({ width, height }) => Math.min(width, height) === shortSide);
      if (size === undefined) return undefined;
      // The largest within its width is itself, since every size listed has its aspect ratio.
      const url = axisOrigin(settings, credentials, { maxWidth: size.width, maxBitrateKbps });
      return { ...size, url };
    }
    case 'rtsp':
      return undefined;
  }
}
