import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The lab: one on-prem site of Boat VMs. The relays, the controlplane and the studio API are assumed up and
// are never faulted here; everything that is faulted runs on the site.
//
//   cam    four RTSP cameras (ffmpeg test pictures with the wall clock burned in) behind a MediaMTX
//   gw-a   gateway agent, the network's active agent: pulls the cameras into the site's MediaMTX gateway
//   gw-b   gateway agent, standby on the same network
//   out-a  show publisher: an output agent rendering the show natively, forwarding the programme to the sink
//   out-b  show publisher on standby: the same image, no output until one is moved to it
//   sink   stands in for the platform (Twitch, YouTube): an RTMP server, and a monitor of what arrives
//
// The site's LAN is a WireGuard mesh (10.99.0.0/24). The sink sits beyond the site's uplink at 10.99.1.1, on the same
// mesh, so cutting a node's uplink also cuts its way to the sink.

export const SETTINGS_FILE = join(homedir(), '.config/conservationtv/boat-ha-lab.env');

/** The settings file's `NAME=value` lines: none if there is no file. */
function fileSettings(): Map<string, string> {
  const settings = new Map<string, string>();
  if (!existsSync(SETTINGS_FILE)) return settings;
  const text = readFileSync(SETTINGS_FILE, 'utf8');
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) settings.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return settings;
}

const SETTINGS = fileSettings();

/** One of the lab's settings, from the environment or else the settings file. */
export function setting(name: string): string | undefined {
  return process.env[name] || SETTINGS.get(name);
}

/** A setting the lab can't run without. */
function required(name: string): string {
  const value = setting(name);
  if (!value) throw new Error(`Set ${name}, in the environment or in ${SETTINGS_FILE}`);
  return value;
}

// The studio API the lab's agents and harness use: this worktree's own (dev/api.sh), published where the VMs reach it
// (they join the tailnet with `lab tailnet`), so API changes can be tried.
export const STUDIO_API_URL = required('HALAB_API_URL');
/** Where the VMs fetch the agent built from this worktree (dev/build-agent.sh), mounted over the image's. */
export const AGENT_BINARY_URL = required('HALAB_AGENT_BINARY_URL');
export const AGENT_VERSION = process.env.HALAB_AGENT_VERSION ?? '2.0.1';
export const AGENT_IMAGE = `ghcr.io/conservationtv/agent:${AGENT_VERSION}`;
export const PUBLISHER_IMAGE = `ghcr.io/conservationtv/agent:${AGENT_VERSION}-publisher`;
export const MEDIAMTX_VERSION = 'v1.22.1';

export const LAB_DIR = fileURLToPath(new URL('..', import.meta.url));
export const STATE_DIR = join(LAB_DIR, '.state');
export const RESULTS_DIR = join(LAB_DIR, 'results');

/** The lab account's session token on the lab's API (dev/sign-in.sh writes it). */
export const TOKEN_FILE = join(STATE_DIR, 'dev-token');

export type Role = 'camera' | 'gateway' | 'output' | 'sink';
export const NODE_NAMES = ['cam', 'gw-a', 'gw-b', 'out-a', 'out-b', 'sink'] as const;
export type NodeName = (typeof NODE_NAMES)[number];

export interface NodeSpec {
  role: Role;
  /** Boat machine size: small (2 vCPU, 4 GB), default (4, 8), large (8, 16). */
  type: 'small' | 'default' | 'large';
  /** The node's address on the mesh. */
  lan: string;
}

export const NODES = {
  cam: { role: 'camera', type: 'default', lan: '10.99.0.10' },
  'gw-a': { role: 'gateway', type: 'small', lan: '10.99.0.21' },
  'gw-b': { role: 'gateway', type: 'small', lan: '10.99.0.22' },
  'out-a': { role: 'output', type: 'large', lan: '10.99.0.31' },
  'out-b': { role: 'output', type: 'large', lan: '10.99.0.32' },
  sink: { role: 'sink', type: 'small', lan: '10.99.1.1' }
} satisfies Record<NodeName, NodeSpec>;

export const SITE_LAN = '10.99.0.0/24';
export const CAMERAS = ['cam1', 'cam2', 'cam3', 'cam4'] as const;
export const SINK_KEY = 'program';

/** The programme the show publisher renders. */
export const PROGRAMME = { width: 1280, height: 720, fps: 30, bitrateKbps: 3000, keyframeSeconds: 2 };
