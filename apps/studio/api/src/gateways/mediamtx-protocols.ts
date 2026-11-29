import type { Protocol } from '@conservationtv/protocols';

// The protocols a MediaMTX gateway is read by (mediamtx.ts): the servers the agent running it registers
// (src/services/gateway-endpoints.ts), each by the URL schemes the protocol's servers have (@conservationtv/protocols).
// It is published to by all of them but HLS, which is read only.

export const MEDIAMTX_PROTOCOLS = [
  'webrtc',
  'rtsp',
  'rtsps',
  'rtmp',
  'rtmps',
  'hls'
] as const satisfies readonly Protocol[];
export type MediamtxProtocol = (typeof MEDIAMTX_PROTOCOLS)[number];
