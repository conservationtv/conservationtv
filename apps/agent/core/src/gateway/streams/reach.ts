import { MEDIAMTX_AUTH_PATH } from './auth.ts';
import { loopback, type MediamtxPorts } from './ports.ts';

export interface MediamtxReach {
  api: string;
  metrics: string;
  authListen: string;
  /** Where MediaMTX asks the agent about authentication, such as `http://127.0.0.1:9996/mediamtx/auth`. */
  authCallback: string;
  /** MediaMTX's RTSP server, as its own paths read one another, such as `rtsp://127.0.0.1:8554`. */
  rtsp: string;
  /** MediaMTX's RTMP server, as the publishers it runs read their paths, such as `rtmp://127.0.0.1:1935`. */
  rtmp: string;
}

/** How the agent and a MediaMTX on the same machine, listening on `ports`, reach each other: all on loopback. */
export function localReach(ports: MediamtxPorts): MediamtxReach {
  return {
    api: `http://${loopback(ports.api)}`,
    metrics: `http://${loopback(ports.metrics)}/metrics`,
    authListen: loopback(ports.auth),
    authCallback: `http://${loopback(ports.auth)}${MEDIAMTX_AUTH_PATH}`,
    rtsp: `rtsp://${loopback(ports.rtsp)}`,
    rtmp: `rtmp://${loopback(ports.rtmp)}`
  };
}
