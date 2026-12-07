import { createStore } from '@conservationtv/store';
import type { Peers } from './iroh/admission.ts';
import type { MediamtxPortPins } from './gateway/streams/ports.ts';

/** How the agent runs MediaMTX. */
export interface MediamtxSettings {
  /**
   * Ports pinned for MediaMTX, each used as given and never moved (gateway/streams/ports.ts): for a firewalled site or a
   * Docker port mapping. Any not named is chosen by the agent, from MediaMTX's own.
   */
  ports?: MediamtxPortPins;
}

export interface NodeCommand {
  path: string;
  /** Variables it needs set, on top of the agent's own: `ELECTRON_RUN_AS_NODE=1` for Electron's, say. */
  env?: Record<string, string>;
}

interface BaseConfiguration {
  name: string;
  directory: string;
  binaryCache?: string;
  secretKey: Uint8Array;
  peers?: Peers;
  /** How the agent runs MediaMTX; without it, as its own child on MediaMTX's own ports. */
  mediamtx?: MediamtxSettings;
  /**
   * The port the agent's OBS serves obs-websocket on, on this machine, when its own (4455) will not do: another OBS
   * there has it, say. Only for an agent that is a show's output.
   */
  obsWebsocketPort?: number;
  /**
   * How to run the agent's Node scripts, when this process's own executable is not Node: in Electron, say. Without it,
   * by `process.execPath` as it is.
   */
  node?: NodeCommand;
}

export interface DirectConfiguration extends BaseConfiguration {
  type: 'direct';
}

export interface ConservationTvConfiguration extends BaseConfiguration {
  type: 'conservationtv';
  studioUrl: string;
}

/** What an agent is started with. The host supplies it; handlers read it with `useConfig()`. */
export type AgentConfiguration = DirectConfiguration | ConservationTvConfiguration;

export const [withConfig, useConfig] = createStore<AgentConfiguration>('config');
