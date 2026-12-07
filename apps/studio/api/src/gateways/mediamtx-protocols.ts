import type { Protocol } from '@conservationtv/protocols';

export const MEDIAMTX_PROTOCOLS = [
  'webrtc',
  'rtsp',
  'rtsps',
  'rtmp',
  'rtmps',
  'hls'
] as const satisfies readonly Protocol[];
export type MediamtxProtocol = (typeof MEDIAMTX_PROTOCOLS)[number];
