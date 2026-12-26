import type { Page } from 'playwright';
import { withCameras, type CameraOptions } from './cameras.ts';

// An agent that says what it is doing, as the page asks of it directly: its machine, its log, and what it downloads and
// runs. Its cameras are cameras.ts's.

/* oxlint-disable typescript/no-explicit-any -- the agent's own shapes, which the app holds them to as it reads them. */
/** What the agent says of its machine and its runtimes. */
export type System = any;

type Level = 'debug' | 'info' | 'warning' | 'error';

/** One line of its log: how long ago in seconds, how bad, where from, and what it says. */
export type Logged = [ago: number, level: Level, category: string, message: string];

interface Download {
  name: 'vignette-native' | 'mediamtx' | 'moq' | 'obs';
  stage: 'downloading' | 'verifying' | 'unpacking' | 'failed';
  receivedBytes: number;
  totalBytes: number;
  startedAt: string;
  error: string | null;
}

declare global {
  var filmSystem: System;
  /** Set to keep it from answering for its machine, and from saying it follows anything. */
  var filmSystemHeld: boolean;
  /** Changes how it is and says so to whoever follows what it does. */
  var filmDoes: (changes: System, downloads?: Download[]) => void;
  var filmLogs: (...lines: Logged[]) => void;
}

const applied = { state: 'applied', revision: 'revision-1' };
const unused = { state: 'applied', revision: null };
const sends = { running: true, pending: 0, submitted: 812, lastSubmittedAt: null, lastError: null };

/** An agent that pulls from its cameras and runs nothing else, on a small computer. */
export const SYSTEM = {
  machine: {
    runtime: {
      ...sends,
      intervalMs: 10_000,
      subjectId: null,
      latest: {
        observedAt: '2026-06-01T10:30:00.000Z',
        cpuUtilisation: 23,
        cpuCount: 4,
        load: 0.94,
        memory: { available: 5_100_000_000, total: 8_200_000_000, free: 2_100_000_000 },
        disk: { total: 62_000_000_000, free: 41_000_000_000 },
        uptimeSeconds: 1_047_000,
        agentRss: 96_000_000,
        addresses: [{ address: '192.0.2.24', interface: 'eth0', preferred: true }]
      }
    },
    apply: applied
  },
  streams: {
    runtime: {
      version: '1.15.3',
      servingVersion: '1.15.3',
      installing: false,
      state: 'running',
      pid: 1482,
      restarts: 0,
      lastError: null
    },
    apply: applied
  },
  metrics: {
    runtime: { ...sends, intervalMs: 10_000, subjectId: null, lastScrapedAt: null, samples: 6 },
    apply: applied
  },
  relayTraffic: { runtime: { ...sends, sources: 0, nodes: 0, lastSampledAt: null }, apply: unused },
  probes: {
    runtime: { ...sends, cameras: 1, unreachable: {}, lastProbedAt: '2026-06-01T10:29:55.000Z' },
    apply: applied
  },
  cameras: { runtime: { cameras: 1, held: {} }, apply: applied },
  obs: {
    runtime: {
      version: null,
      installing: false,
      output: null,
      control: null,
      collection: null,
      streaming: null,
      recording: null,
      program: null,
      inputs: { reading: {} },
      reports: null,
      state: 'stopped',
      pid: null,
      restarts: 0,
      lastError: null
    },
    apply: unused
  },
  channels: { runtime: { ...sends, channels: 0, lastReadAt: null }, apply: unused },
  show: { runtime: { show: null, phase: null }, apply: unused },
  chat: {
    runtime: { connected: false, channels: 0, commands: 0, triggered: 0, lastTriggeredAt: null },
    apply: unused
  },
  peers: { runtime: { peers: 0 }, apply: unused }
};

/** Runs in the page, before the app and after its cameras: answers for the agent, by the path asked for. */
function install(system: System) {
  globalThis.filmSystem = system;
  globalThis.filmSystemHeld = false;
  let downloads: Download[] = [];
  let sequence = 0;
  const logged: object[] = [];
  const text = new TextEncoder();
  type Follower = ReadableStreamDefaultController<Uint8Array>;
  const followers = { activity: new Set<Follower>(), logs: new Set<Follower>() };
  const event = (name: string, data: System) => text.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  const doing = () => event('activity', { downloads, system: globalThis.filmSystem });

  globalThis.filmDoes = (changes, now = downloads) => {
    downloads = now;
    const next = structuredClone(globalThis.filmSystem);
    for (const [key, runtime] of Object.entries<System>(changes)) {
      Object.assign(next[key].runtime, runtime);
      next[key].apply = { state: 'applied', revision: 'revision-1' };
    }
    globalThis.filmSystem = next;
    for (const follower of followers.activity) follower.enqueue(doing());
  };
  globalThis.filmLogs = (...lines) => {
    const made = lines.map(([ago, level, category, message]) => ({
      sequence: ++sequence,
      timestamp: Date.now() - ago * 1000,
      level,
      category,
      message
    }));
    logged.push(...made);
    for (const follower of followers.logs) follower.enqueue(event('lines', { run: 'run-1', lines: made }));
  };

  /** Goes on once it isn't held. */
  const free = async () => {
    while (globalThis.filmSystemHeld) await new Promise(done => setTimeout(done, 30));
  };
  const follow = (to: Set<Follower>, first: () => Uint8Array) => {
    let own: Follower | undefined = undefined;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        own = controller;
        to.add(controller);
        controller.enqueue(first());
      },
      cancel: () => void (own && to.delete(own))
    });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const others = globalThis.filmAgent;
  // The three paths that are its own, once it isn't held, and any other as its cameras answer.
  globalThis.filmAgent = async (input, init) => {
    if (globalThis.filmAgentGone) throw new Error(globalThis.filmAgentGone);
    const { pathname } = new URL(new Request(input, init).url);
    const own = ['/system', '/logs/events', '/activity/events'].includes(pathname);
    if (!own) return others(input, init);
    await free();
    if (pathname === '/activity/events') return follow(followers.activity, doing);
    if (pathname === '/logs/events')
      return follow(followers.logs, () => event('lines', { run: 'run-1', lines: logged }));
    // What it measured went out a few seconds ago, whenever it is asked.
    globalThis.filmSystem.metrics.runtime.lastSubmittedAt = new Date(Date.now() - 4000).toISOString();
    return new Response(JSON.stringify(globalThis.filmSystem), { headers: { 'Content-Type': 'application/json' } });
  };
}

/** Readies a page for such an agent: before what else answers the page, which goes before what this does. */
export async function withAgent(page: Page, system: System = SYSTEM, cameras: CameraOptions = {}) {
  await withCameras(page, cameras);
  await page.addInitScript(install, system);
}
