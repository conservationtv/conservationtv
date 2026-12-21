import { execFileSync } from 'node:child_process';

import { CAMERAS, NODE_NAMES, type NodeName } from './config.ts';
import type { Faults } from './faults.ts';
import { steady } from './observe.ts';
import type { LabState, Studio } from './state.ts';
import { activeAgent, ok, outputDevice, studio } from './studio.ts';

// The site as the HA experiments need it: who holds each job now, who stands by, and whether everyone is in place
// before a fault. Failover is sticky (a machine that returns stays the standby), so a trial faults whichever machine
// holds the job at the time, and the pairs trade places from trial to trial.

export interface Roles {
  /** The network's active agent (the camera gateway), and the agent standing by for it. */
  gateway: NodeName;
  gatewayStandby: NodeName;
  /** The output's device (the show publisher), and the agent standing by for it. */
  publisher: NodeName;
  publisherStandby: NodeName;
}

const GATEWAYS: NodeName[] = ['gw-a', 'gw-b'];
const PUBLISHERS: NodeName[] = ['out-a', 'out-b'];

function nodeOf(s: Studio, agentId: string | null): NodeName | undefined {
  return NODE_NAMES.find(node => s.agents[node] !== undefined && s.agents[node].id === agentId);
}

/** The lab's database (dev/docker-compose.yml), for what the API has no operation for yet. */
export function sql(statement: string): string {
  return execFileSync(
    'docker',
    ['exec', 'ctv-halab-postgres-1', 'psql', '-U', 'studio', '-d', 'studio', '-Atc', statement],
    { encoding: 'utf8' }
  ).trim();
}

/** Who holds each job now, and who stands by. Fails if either job is held by nobody, or by a node of the other kind. */
export async function roles(s: Studio): Promise<Roles> {
  const gateway = nodeOf(s, await activeAgent(s));
  const publisher = nodeOf(s, await outputDevice(s));
  if (!gateway || !GATEWAYS.includes(gateway))
    throw new Error(`The active agent is ${gateway ?? 'nobody'}, not a gateway`);
  if (!publisher || !PUBLISHERS.includes(publisher)) throw new Error(`The output runs on ${publisher ?? 'nothing'}`);
  return {
    gateway,
    gatewayStandby: GATEWAYS.find(n => n !== gateway)!,
    publisher,
    publisherStandby: PUBLISHERS.find(n => n !== publisher)!
  };
}

/**
 * The standbys named: both gateway agents stand by for the network (priority above zero; the publishers never take it),
 * and the publisher that isn't running the output stands by for it.
 */
export async function arrangeStandbys(s: Studio): Promise<void> {
  const api = studio();
  const now = await roles(s);
  await ok(
    api.organisations.outputs.setStandby.v1({
      id: s.organisationId,
      outputId: s.outputId,
      deviceId: s.agents[now.publisherStandby]!.id
    }),
    'standby of the output'
  );
  for (const [node, priority] of [
    ['gw-a', 20],
    ['gw-b', 10]
  ] as const) {
    await ok(
      api.organisations.agents.update.v1({ id: s.organisationId, agentId: s.agents[node]!.id, priority }),
      `priority of ${node}`
    );
  }
}

/** The agents the organisation's controller is hearing from. */
export async function attending(s: Studio): Promise<Set<NodeName>> {
  const api = studio();
  const { agents } = await ok(api.organisations.controller.get.v1({ id: s.organisationId }), 'controller');
  const nodes = agents.filter(agent => agent.attending).map(agent => nodeOf(s, agent.deviceId));
  return new Set(nodes.filter(node => node !== undefined));
}

/** Why the site isn't ready for a fault, if it isn't: the programme steady, every agent asking, the standbys named. */
export async function notReady(state: LabState, s: Studio): Promise<string[]> {
  const why: string[] = [];
  const programme = await steady(state);
  if (!programme.ok) why.push(...programme.why);
  const heard = await attending(s);
  for (const node of [...GATEWAYS, ...PUBLISHERS]) {
    if (!heard.has(node)) why.push(`${node} is not attending`);
  }
  const standby = sql(`select standby_device_id from output_device where output_id = '${s.outputId}'`);
  if (!standby) why.push('the output has no standby');
  return why;
}

/** Every fault undone and every agent running: the machines as they are after a repair, whoever holds each job. */
export async function repair(faults: Faults): Promise<void> {
  const site = NODE_NAMES.filter(n => n !== 'sink');
  await Promise.all(site.map(n => faults.reconnect(n)));
  await Promise.all(
    [...GATEWAYS, ...PUBLISHERS].map(async n => {
      if (!(await faults.agentStatus(n)).startsWith('running')) await faults.agentStart(n);
    })
  );
  await Promise.all(CAMERAS.map(c => faults.cameraOn(c)));
}
