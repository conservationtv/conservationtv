import { and, desc, eq } from 'drizzle-orm';
import { agents, decisions, outputDevices, outputs } from '../db/schema.ts';
import { useDB } from '../db/transaction.ts';
import { syncBroadcasters } from '../services/outputs.ts';
import type { Move, Site } from './decide.ts';

// The controller's reading and writing (src/control/host.ts), as trusted code: the site it decides from, the moves it
// makes, and the record of who holds what and why (`decision`). The database is where its decisions are kept: the
// plan reads them from there like everything else, and a controller that starts with nothing starts from there.

/** The organisation's agents and the outputs on them. */
export async function selectSite(organisationId: string): Promise<Site> {
  const db = useDB({ trusted: true });
  const siteAgents = await db
    .select({ id: agents.id, networkId: agents.networkId, active: agents.active, priority: agents.priority })
    .from(agents)
    .where(eq(agents.organisationId, organisationId));
  const siteOutputs = await db
    .select({
      outputId: outputDevices.outputId,
      deviceId: outputDevices.deviceId,
      standbyDeviceId: outputDevices.standbyDeviceId,
      showId: outputs.showId
    })
    .from(outputDevices)
    .innerJoin(outputs, eq(outputs.id, outputDevices.outputId))
    .where(eq(outputDevices.organisationId, organisationId));
  return { agents: siteAgents, outputs: siteOutputs };
}

/** Make `agent` its network's active one, if who it takes the network from still has it. Whether it was. */
async function moveNetwork(organisationId: string, move: Move): Promise<boolean> {
  const db = useDB({ trusted: true });
  const onNetwork = and(eq(agents.organisationId, organisationId), eq(agents.networkId, move.subjectId));
  const [holder] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(onNetwork, eq(agents.active, true)));
  const held = holder?.id ?? null;
  if (held !== move.from) return false;
  // The holder stands down first: the network has one active agent at most.
  await db
    .update(agents)
    .set({ active: false })
    .where(and(onNetwork, eq(agents.active, true)));
  const activated = await db
    .update(agents)
    .set({ active: true })
    .where(and(onNetwork, eq(agents.id, move.to)))
    .returning({ id: agents.id });
  return activated.length > 0;
}

/** Move an output to its standby, the two swapping places, if both are still as the move says. Whether it was. */
async function moveOutput(organisationId: string, move: Move): Promise<boolean> {
  if (move.from === null) return false;
  const db = useDB({ trusted: true });
  const moved = await db
    .update(outputDevices)
    .set({ deviceId: move.to, standbyDeviceId: move.from })
    .where(
      and(
        eq(outputDevices.organisationId, organisationId),
        eq(outputDevices.outputId, move.subjectId),
        eq(outputDevices.deviceId, move.from),
        eq(outputDevices.standbyDeviceId, move.to)
      )
    )
    .returning({ outputId: outputDevices.outputId });
  return moved.length > 0;
}

/** Why a takeover was made, in words. */
function quietDetail(move: Move): string {
  if (move.quietMs === null) return 'Nothing held it';
  return `Unheard for ${Math.round(move.quietMs / 1000)} s`;
}

/**
 * Make the moves that still hold: each only if who it takes the work from still has it, so one decided from a site
 * that has since changed does nothing. Each made is recorded with its cause, and the devices outputs moved to are
 * given their channels' stream keys in place of those they left. Returns those made.
 */
export async function applyMoves(organisationId: string, moves: Move[]): Promise<Move[]> {
  const db = useDB({ trusted: true });
  const made: Move[] = [];
  for (const move of moves) {
    const make = move.kind === 'network' ? moveNetwork : moveOutput;
    const moved = await make(organisationId, move);
    if (!moved) continue;
    await db.insert(decisions).values({
      organisationId,
      kind: move.kind,
      subjectId: move.subjectId,
      deviceId: move.to,
      previousDeviceId: move.from,
      cause: 'quiet',
      detail: quietDetail(move)
    });
    made.push(move);
  }
  if (made.some(move => move.kind === 'output')) await syncBroadcasters(organisationId);
  return made;
}

/** Who holds a network (its active agent) or an output (its device), or nobody. */
interface Holder {
  kind: 'network' | 'output';
  subjectId: string;
  deviceId: string | null;
}

/** Who holds each of the site's networks and outputs. */
function holdersOf(site: Site): Holder[] {
  const networkIds = new Set(site.agents.map(agent => agent.networkId));
  const networks = [...networkIds].map((subjectId): Holder => {
    const active = site.agents.find(agent => agent.networkId === subjectId && agent.active);
    return { kind: 'network', subjectId, deviceId: active?.id ?? null };
  });
  const outputs = site.outputs.map((output): Holder => ({
    kind: 'output',
    subjectId: output.outputId,
    deviceId: output.deviceId
  }));
  return [...networks, ...outputs];
}

/**
 * Record who holds each network and output now, wherever that differs from the last decision recorded for it: a
 * change someone made (`command`), which reaches the controller only as word that something changed. The first time
 * a holder is seen it is recorded the same way, as held from now.
 */
export async function recordCommands(organisationId: string, site: Site): Promise<void> {
  const db = useDB({ trusted: true });
  for (const holder of holdersOf(site)) {
    const [last] = await db
      .select({ deviceId: decisions.deviceId })
      .from(decisions)
      .where(and(eq(decisions.organisationId, organisationId), eq(decisions.subjectId, holder.subjectId)))
      .orderBy(desc(decisions.decidedAt), desc(decisions.id))
      .limit(1);
    // Nothing to record for work nobody has held, nor for work still with whoever was last recorded.
    const recorded = last === undefined ? null : last.deviceId;
    if (recorded === holder.deviceId) continue;
    await db.insert(decisions).values({
      organisationId,
      kind: holder.kind,
      subjectId: holder.subjectId,
      deviceId: holder.deviceId,
      previousDeviceId: recorded,
      cause: 'command'
    });
  }
}
