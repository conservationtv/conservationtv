import type { ActivitySnapshot, System } from '@conservationtv/agent-sdk';

// What an agent is doing, in words: its downloads and the runtimes it has been asked to run, from the snapshot it
// streams (agent-activity-stream.ts). Only what someone waiting on it would care about: each
// download, and for each runtime it has a spec for, whether it is being set up, running, or failing and why. Runtimes
// it has no spec for are left out, as are its reporters' counters.

/** How one thing the agent does is going. */
export type ActivityState = 'working' | 'done' | 'failed';

/** One thing the agent is doing, or has done, said for someone waiting on it. */
export interface ActivityItem {
  /** Stable while the same thing is going on, for React. */
  id: string;
  state: ActivityState;
  title: string;
  /** Why it failed, or more about it. */
  detail?: string;
  /** How far it has got, 0–100, for a download whose size is known; null for one whose size isn't. */
  progress?: number | null;
}

type Download = ActivitySnapshot['downloads'][number];
type KeyStatus = System[keyof System];

/** What the agent calls the binaries it downloads, in words. */
const BINARY_NAMES = new Map([
  ['vignette-native', 'the renderer'],
  ['mediamtx', 'the media server'],
  ['moq', 'the stream publisher'],
  ['obs', 'OBS']
]);

/** How far a download has got, as a percentage while its size is known. */
function percentOf({ receivedBytes, totalBytes }: Download): number | null {
  if (!totalBytes) return null;
  return Math.min(100, Math.round((receivedBytes / totalBytes) * 100));
}

/** A download, by its stage. */
function downloadItem(download: Download): ActivityItem {
  const what = BINARY_NAMES.get(download.name) ?? download.name;
  const id = `download:${download.name}:${download.startedAt}`;
  if (download.stage === 'failed') {
    return { id, state: 'failed', title: `Couldn’t download ${what}`, detail: download.error ?? undefined };
  }
  if (download.stage === 'downloading') {
    return { id, state: 'working', title: `Downloading ${what}`, progress: percentOf(download) };
  }
  const doing = download.stage === 'unpacking' ? 'Unpacking' : 'Checking';
  return { id, state: 'working', title: `${doing} ${what}` };
}

/** Whether the agent has a spec for the key: one with none isn't asked to run anything. */
function inUse(status: KeyStatus): boolean {
  return status.apply.revision !== null;
}

/** The key's spec failing to apply, if it is. */
function applyFailure(key: string, what: string, status: KeyStatus): ActivityItem | undefined {
  if (status.apply.state !== 'failed') return undefined;
  return { id: `${key}:apply`, state: 'failed', title: `Couldn’t set up ${what}`, detail: status.apply.error };
}

/** The media server that pulls the cameras, by its process. */
function streamsItem({ runtime }: System['streams']): ActivityItem {
  const id = 'streams';
  if (runtime.installing) return { id, state: 'working', title: 'Installing the media server' };
  if (runtime.state === 'running') return { id, state: 'done', title: 'Media server running' };
  if (runtime.state === 'crashed') {
    return { id, state: 'failed', title: 'The media server stopped', detail: runtime.lastError ?? undefined };
  }
  return { id, state: 'working', title: 'Starting the media server' };
}

/** The cameras it reaches, or why one it is asked to reach isn't there. */
function probesItems({ runtime }: System['probes']): ActivityItem[] {
  const unreachable = Object.entries(runtime.unreachable).map(([subject, reason]): ActivityItem => ({
    id: `probes:${subject}`,
    state: 'failed',
    title: 'A camera can’t be reached',
    detail: reason
  }));
  if (unreachable.length > 0) return unreachable;
  if (runtime.cameras === 0) return [];
  if (runtime.lastProbedAt === null) return [{ id: 'probes', state: 'working', title: 'Looking for the cameras' }];
  const cameras = runtime.cameras === 1 ? '1 camera' : `${runtime.cameras} cameras`;
  return [{ id: 'probes', state: 'done', title: `Reaching ${cameras}` }];
}

/** The output, by its process and then its stream. */
function obsItem({ runtime }: System['obs']): ActivityItem {
  const id = 'obs';
  if (runtime.installing) return { id, state: 'working', title: 'Installing the output' };
  if (runtime.state === 'crashed') {
    return { id, state: 'failed', title: 'The output stopped', detail: runtime.lastError ?? undefined };
  }
  if (runtime.state !== 'running') return { id, state: 'working', title: 'Starting the output' };
  if (runtime.streaming === 'streaming') return { id, state: 'done', title: 'Streaming' };
  if (runtime.streaming === 'reconnecting') return { id, state: 'working', title: 'Reconnecting to the channels' };
  return { id, state: 'working', title: 'Starting to stream' };
}

/** What the show is doing as it comes up, in words. */
const SHOW_PHASES = new Map<string, Omit<ActivityItem, 'id'>>([
  ['connecting', { state: 'working', title: 'Connecting to the show' }],
  ['downloading-assets', { state: 'working', title: 'Downloading the show’s graphics' }],
  ['synchronising', { state: 'working', title: 'Syncing the show' }],
  ['settled', { state: 'done', title: 'Show ready' }],
  ['disconnected', { state: 'working', title: 'Reconnecting to the show' }],
  ['error', { state: 'failed', title: 'The show couldn’t be drawn' }]
]);

/** The show the output draws, by its phase; none while it has none to say. */
function showItem({ runtime }: System['show']): ActivityItem | undefined {
  const phase = runtime.phase === null ? undefined : SHOW_PHASES.get(runtime.phase);
  return phase && { id: 'show', ...phase };
}

/** One runtime's lines: its spec failing, or else what it says; none while it has no spec. */
function runtimeItems<Status extends KeyStatus>(
  key: string,
  what: string,
  status: Status,
  items: (status: Status) => ActivityItem | ActivityItem[] | undefined
): ActivityItem[] {
  if (!inUse(status)) return [];
  const failure = applyFailure(key, what, status);
  if (failure) return [failure];
  return [items(status)].flat().filter(item => item !== undefined);
}

/** Everything the agent is doing, downloads first, then each runtime it runs in the order a stream comes up. */
export function activityItems({ downloads, system }: ActivitySnapshot): ActivityItem[] {
  return [
    ...downloads.map(downloadItem),
    ...runtimeItems('streams', 'the media server', system.streams, streamsItem),
    ...runtimeItems('probes', 'the cameras', system.probes, probesItems),
    ...runtimeItems('obs', 'the output', system.obs, obsItem),
    ...runtimeItems('show', 'the show', system.show, showItem)
  ];
}
