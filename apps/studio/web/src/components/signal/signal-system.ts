import type { Status } from '@/components/common/status';

export type SignalStatus = Status | 'degraded';

/** Where a channel is: one of the platforms, or any RTMP destination entered by hand. */
export type SignalPlatform = 'twitch' | 'youtube' | 'tiktok' | 'rtmp';

export const PLATFORM_NAMES = {
  twitch: 'Twitch',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  rtmp: 'RTMP'
} satisfies Record<SignalPlatform, string>;

export interface SignalChannel {
  id: string;
  platform: SignalPlatform;
  handle: string;
  broadcast: string;
  status: SignalStatus;
  level: 0 | 1 | 2 | 3;
  viewers?: number;
  off?: boolean;
}

export interface SignalBroadcast {
  id: string;
  name: string;
  width: number;
  height: number;
  recording: boolean;
  agent: string;
  /** The show it follows, when the studio drives it; none when it's driven from outside, or follows no show yet. */
  showId?: string;
  status: SignalStatus;
}

export interface SignalSource {
  id: string;
  name: string;
  device: string;
  kind: 'camera' | 'obs' | 'rtmp' | 'browser';
  status: SignalStatus;
  feeds: string[];
  network?: string;
  gateway?: string;
}

export interface SignalNetwork {
  id: string;
  name: string;
  agent: string;
  agentId?: string;
  /** The agent's state: when it's down, nothing on the network can be seen. */
  status: SignalStatus;
}

export interface SignalSubgroup {
  id: string;
  name: string;
  network: string;
  cameras: string[];
}

export interface SignalGateway {
  id: string;
  name: string;
  hosted: boolean;
}

export interface SignalSystem {
  channels: SignalChannel[];
  broadcasts: SignalBroadcast[];
  /** The first is the one every source is read at, unless the source names another (`gateway`). */
  gateways: SignalGateway[];
  networks: SignalNetwork[];
  cameras: SignalSource[];
  subgroups: SignalSubgroup[];
  /** Pushed from anywhere; never grouped. */
  ingests: SignalSource[];
}
