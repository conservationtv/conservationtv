// What the main process and the renderer say to each other, through the preload's bridge (src/preload/index.ts).
// Plain data only: everything crosses IPC by structured clone.

export interface AgentIdentity {
  id: string;
  name: string;
  apiUrl: string;
}

export interface RuntimeView {
  key: string;
  /** Whether the runtime has taken its latest spec: `failed` carries why not. */
  apply: 'applying' | 'applied' | 'failed';
  error: string | null;
}

/** The agent as the window shows it. */
export interface DesktopState {
  /** The agent this app is set up as, or `null` until a link from the studio sets it up. */
  agent: AgentIdentity | null;
  state: 'stopped' | 'starting' | 'running' | 'stopping';
  runtimes: RuntimeView[];
  error: string | null;
}

/** One line of the agent's log. */
export interface LogLine {
  /** Milliseconds since the epoch. */
  timestamp: number;
  level: 'trace' | 'debug' | 'info' | 'warning' | 'error' | 'fatal';
  category: string;
  message: string;
}

export interface DesktopBridge {
  state(): Promise<DesktopState>;
  onState(listener: (state: DesktopState) => void): () => void;
  logs(): Promise<LogLine[]>;
  onLog(listener: (line: LogLine) => void): () => void;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Stop the agent and forget it, key and all, after the person confirms. */
  forget(): Promise<void>;
  openDataFolder(): Promise<void>;
  openLogFolder(): Promise<void>;
}

export const CHANNELS = {
  state: 'desktop:state',
  stateChanged: 'desktop:state-changed',
  logs: 'desktop:logs',
  logged: 'desktop:logged',
  start: 'desktop:start',
  stop: 'desktop:stop',
  forget: 'desktop:forget',
  openDataFolder: 'desktop:open-data-folder',
  openLogFolder: 'desktop:open-log-folder'
} as const;
