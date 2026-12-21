import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type NodeName, STATE_DIR } from './config.ts';

// What the lab has made, kept between runs in .state/lab.json (gitignored): the VMs, the mesh's keys, and the studio
// objects, so a run reuses a lab that is up instead of making another.

export interface Vm {
  name: NodeName;
  id: string;
  ipv6: string;
  lan: string;
  wgPrivate: string;
  wgPublic: string;
}

/** An agent's device in the studio: its id, and its private key as the agent takes it. */
export interface AgentKeys {
  id: string;
  secretHex: string;
}

export interface Studio {
  organisationId: string;
  networkId: string;
  gatewayId: string;
  agents: Partial<Record<NodeName, AgentKeys>>;
  cameras: Record<string, string>;
  streams: Record<string, string>;
  showId: string;
  channelId: string;
  outputId: string;
  forwardId: string;
}

/** The studio setup while it is being made: any id may be missing yet, the maps are always there. */
export interface StudioDraft extends Partial<Studio> {
  agents: Studio['agents'];
  cameras: Studio['cameras'];
  streams: Studio['streams'];
}

export interface LabState {
  createdAt: string;
  vms: Partial<Record<NodeName, Vm>>;
  studio?: StudioDraft;
  /** Steps of provisioning done, so a rerun picks up where one failed. */
  done: string[];
}

const FILE = join(STATE_DIR, 'lab.json');

export function readState(): LabState {
  try {
    // SAFETY: lab.json is only written by `writeState`, from a LabState.
    return JSON.parse(readFileSync(FILE, 'utf8')) as LabState;
  } catch {
    return { createdAt: new Date().toISOString(), vms: {}, done: [] };
  }
}

export function writeState(state: LabState): void {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

export function vmOf(state: LabState, name: NodeName): Vm {
  const vm = state.vms[name];
  if (!vm) throw new Error(`The lab has no ${name}: run \`pnpm lab up\``);
  return vm;
}

export function studioOf(state: LabState): Studio {
  const studio = state.studio;
  if (!studio?.outputId) throw new Error('The lab has no studio setup: run `pnpm lab up`');
  // SAFETY: `setUpStudio` sets outputId after every other field but forwardId, which it sets next in the same run:
  // a state with outputId is a whole Studio unless that run failed between the two.
  return studio as Studio;
}
