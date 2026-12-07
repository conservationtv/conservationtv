import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { arkenv } from '@arkenv/standard';
import { Agent, MediamtxPortPinsSchema, PeersSchema } from '@conservationtv/agent-api';
import { z } from 'zod';

export const config = {
  AGENT_NAME: z.string().min(1).default('agent'),
  AGENT_MODE: z.enum(['conservationtv', 'direct']).default('conservationtv'),
  STUDIO_API_URL: z.url().optional(),
  AGENT_SECRET_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, 'AGENT_SECRET_KEY must be 32 bytes of hex')
    .transform(text => new Uint8Array(Buffer.from(text, 'hex'))),
  AGENT_DATA_DIR: z.string().min(1).default('data'),
  AGENT_BINARY_CACHE: z.string().min(1).optional(),
  AGENT_PEERS_FILE: z.string().min(1).optional(),
  /**
   * JSON pinning any of the ports MediaMTX listens on, such as `{"rtsp":9554,"api":9897}`, for a firewalled site or a
   * Docker port mapping: `rtsp`, `rtp`, `rtcp`, `rtsps`, `srtp`, `srtcp`, `rtmp`, `rtmps`, `hls`, `webrtc`,
   * `webrtcUdp`, `srt`, and on loopback `api`, `metrics` and `auth`; `rtp` and `rtcp` (and `srtp` and `srtcp`) together,
   * an even port and the next. A pinned port is used as given and never moved: if another program has it, MediaMTX is
   * not started, saying which, and is tried again. Those not pinned need no setting: the agent uses the one it used
   * last time, else MediaMTX's own, and moves one that is taken to a free one, with a warning. The agent registers where
   * it listens with the studio API, so nothing else needs telling.
   */
  AGENT_MEDIAMTX_PORTS: z
    .string()
    .min(1)
    .transform(text => MediamtxPortPinsSchema.parse(JSON.parse(text)))
    .optional(),
  /**
   * The port the agent's OBS serves obs-websocket on, when OBS's own (4455) is taken, such as by another OBS on the
   * machine. Only matters for an agent that is a show's output.
   */
  AGENT_OBS_WEBSOCKET_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
  SHUTDOWN_DELAY_MS: z.coerce.number().int().positive().default(10_000)
};

export type Variables = ReturnType<typeof arkenv<typeof config>>;

export const services = (variables: Variables) => {
  // Required clients
  const agent = (() => {
    const name = variables.AGENT_NAME;
    const secretKey = variables.AGENT_SECRET_KEY;
    const directory = resolve(variables.AGENT_DATA_DIR);
    const binaryCache = variables.AGENT_BINARY_CACHE;
    const peers = (() => {
      const file = variables.AGENT_PEERS_FILE;
      if (file === undefined) return undefined;
      const text = readFileSync(file, 'utf8');
      const json: unknown = JSON.parse(text);
      return PeersSchema.parse(json);
    })();
    const mediamtx = { ports: variables.AGENT_MEDIAMTX_PORTS };
    const obsWebsocketPort = variables.AGENT_OBS_WEBSOCKET_PORT;
    if (variables.AGENT_MODE === 'direct') {
      return new Agent({ type: 'direct', name, secretKey, directory, binaryCache, peers, mediamtx, obsWebsocketPort });
    }

    if (variables.STUDIO_API_URL === undefined) {
      throw new Error('AGENT_MODE=conservationtv needs STUDIO_API_URL');
    }

    return new Agent({
      type: 'conservationtv',
      name,
      secretKey,
      directory,
      binaryCache,
      peers,
      mediamtx,
      obsWebsocketPort,
      studioUrl: variables.STUDIO_API_URL
    });
  })();

  return {
    agent
  };
};
