// What the organisation's controller (src/control/host.ts) decides, as a function of what it knows: which standby
// takes over which work, when one asks and whoever holds the work has gone quiet. Nothing here reads a clock, a
// database or a socket: the site is given as the database has it, and how long each agent has been quiet as the
// controller's sockets say. The plan (src/plan) is the other half: given these decisions, what each device does.
//
// Two kinds of work move:
// - a network's active agent (its camera gateway and camera control), to the standby with the highest priority above
//   zero among those answering (an agent at priority zero never takes over);
// - an output, to its standby device, the two swapping places.
//
// Neither moves back by itself when the first agent returns: it finds itself the standby, and stops what it ran.

/** How long an agent may go unheard before a standby takes over. Agents are heard every 3 s. */
export const TAKEOVER_AFTER_MS = 10_000;

export interface SiteAgent {
  id: string;
  networkId: string;
  active: boolean;
  priority: number;
}

export interface SiteOutput {
  outputId: string;
  deviceId: string;
  standbyDeviceId: string | null;
  /** The show the output follows, if it follows one. */
  showId: string | null;
}

/** The organisation's agents and the outputs that run on them, as the database has them. */
export interface Site {
  agents: SiteAgent[];
  outputs: SiteOutput[];
}

/** How long an agent has gone unheard, in milliseconds. */
export type Quiet = (agentId: string) => number;

/** A piece of work moved to the standby that asked: a network's active agent, or an output's device. */
export interface Move {
  kind: 'network' | 'output';
  /** The network, or the output. */
  subjectId: string;
  /** Who held it, if anyone did. */
  from: string | null;
  to: string;
  /** How long `from` had gone unheard. */
  quietMs: number | null;
}

/** Whether the agent stands by for anything, and so is the one to ask whether it should take over. */
export function standsBy(site: Site, agentId: string): boolean {
  const agent = site.agents.find(candidate => candidate.id === agentId);
  if (agent === undefined) return false;
  if (!agent.active && agent.priority > 0) return true;
  return site.outputs.some(output => output.standbyDeviceId === agentId);
}

/** The network `agent` takes over, if it stands by for one whose active agent has gone quiet and is the best to. */
function networkMove(site: Site, agent: SiteAgent, quiet: Quiet): Move | undefined {
  if (agent.active || agent.priority <= 0) return undefined;
  const answering = (agentId: string) => quiet(agentId) < TAKEOVER_AFTER_MS;
  const onNetwork = site.agents.filter(candidate => candidate.networkId === agent.networkId);
  const holder = onNetwork.find(candidate => candidate.active);
  // Whoever is active and still answering keeps the network.
  if (holder !== undefined && answering(holder.id)) return undefined;
  // Otherwise the best standby still answering takes it: the one asking is, or it would not be asking.
  const standbys = onNetwork.filter(candidate => candidate.priority > 0 && !candidate.active);
  const [best] = standbys
    .filter(candidate => candidate.id === agent.id || answering(candidate.id))
    .toSorted((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  if (best?.id !== agent.id) return undefined;
  const quietMs = holder === undefined ? null : quiet(holder.id);
  return { kind: 'network', subjectId: agent.networkId, from: holder?.id ?? null, to: agent.id, quietMs };
}

/** The output `agent` takes over, if it stands by for one whose device has gone quiet. */
function outputMove(site: Site, agent: SiteAgent, quiet: Quiet): Move | undefined {
  // An agent runs one output: it takes one over only while it runs none.
  if (site.outputs.some(output => output.deviceId === agent.id)) return undefined;
  const stoodBy = site.outputs.find(
    output => output.standbyDeviceId === agent.id && quiet(output.deviceId) >= TAKEOVER_AFTER_MS
  );
  if (stoodBy === undefined) return undefined;
  const quietMs = quiet(stoodBy.deviceId);
  return { kind: 'output', subjectId: stoodBy.outputId, from: stoodBy.deviceId, to: agent.id, quietMs };
}

/** What `asking`, which is answering, takes over now. */
export function decide(site: Site, asking: string, quiet: Quiet): Move[] {
  const agent = site.agents.find(candidate => candidate.id === asking);
  if (agent === undefined) return [];
  const moves = [networkMove(site, agent, quiet), outputMove(site, agent, quiet)];
  return moves.filter(move => move !== undefined);
}
