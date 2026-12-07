import type { AxisSettings, CameraCredentials, CameraSettings, Resolution, RtspSettings } from './settings.ts';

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

function axisResolution(resolutions: Resolution[], maxWidth: number) {
  const sizes = resolutions.map(resolution => {
    const [width = 0, height = 0] = resolution.split('x').map(Number);
    return { width, height };
  });
  const bySize = sizes.toSorted((a, b) => b.width - a.width);
  const largest = bySize[0]!;
  const matching = bySize.filter(size => size.width * largest.height === largest.width * size.height);
  const chosen = matching.find(size => size.width <= maxWidth) ?? matching.at(-1)!;
  return `${chosen.width}x${chosen.height}`;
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
