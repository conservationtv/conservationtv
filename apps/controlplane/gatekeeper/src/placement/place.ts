import { sql } from 'drizzle-orm';
import type { Queryable as Database } from '../db/client.ts';
import type { MoqRelay } from '../env/config.ts';
import { useEnvironment } from '../env/env.ts';
import { GatekeeperError } from '../errors.ts';
import type { Location } from '../grants/grant.ts';
import { machineStandings, type MachineStanding } from '../relays/machines.ts';
import {
  drainingNodes,
  isolatedNodes,
  MEASURED_FRESH_MS,
  moment,
  publisherNodes,
  relayLoads,
  silentNodes,
  type Moment
} from './load.ts';
import type { SessionKind } from './weights.ts';

/** What is being placed: a MoQ credential's root beneath its namespace, what its sessions carry, and its holder. */
export interface PlacementRequest {
  root: string;
  /** The root's tenant prefix, `namespace/organisation/`, within which its publishers are looked for. */
  tenantPrefix: string | undefined;
  kind: SessionKind;
  weightKbps: number;
  location?: Location;
  /**
   * The node a live session of the same holder at this root is on, if any (`heldRelay`): a renewal stays on it while it
   * is configured, answering, joined to the mesh and not being drained, so it joins that session in band.
   */
  held?: string;
}

/** A relay as placement sees it: its budgets and its expected load, in kbit/s. */
export interface RelayStanding {
  relay: MoqRelay;
  load: number;
  soft: number;
  hard: number;
  silent: boolean;
  /** Whether it is cut off from every other relay: placed on as if it were silent, though it still admits sessions. */
  isolated: boolean;
  /** Since when an administrator has been emptying it, if they are: placement passes over it. */
  drainingSince: Date | null;
  /** What its machine was lately read to be using of its CPU and memory; absent without a recent reading. */
  machine?: MachineStanding;
}

/** Which of a relay's limits it is at or over: its budget of traffic, or its machine's CPU or memory. */
export type Limited = 'budget' | 'cpu' | 'memory';

/**
 * The limit that keeps `weightKbps` more off a relay, if any: its soft or hard budget, which the weight would take it
 * over, or its machine's CPU or memory, which is over its own soft or hard limit already. A machine with no recent
 * reading is held to its budget alone.
 */
export function limitedBy(standing: RelayStanding, limit: 'soft' | 'hard', weightKbps = 0): Limited | undefined {
  if (standing.load + weightKbps > standing[limit]) return 'budget';
  const { machine } = standing;
  if (machine === undefined) return undefined;
  const limits = useEnvironment().variables.MOQ_RESOURCE_LIMITS;
  if (machine.cpu > limits.cpu[limit]) return 'cpu';
  if (machine.memory > limits.memory[limit]) return 'memory';
  return undefined;
}

/** Where a credential is placed: the relay to dial, and the others, in the order to try them if it cannot be reached. */
export interface Placement {
  relay: MoqRelay;
  fallbacks: MoqRelay[];
  /** Whether it stays on the relay its holder's live session is on: a renewal, which reserves nothing. */
  held: boolean;
}

const EARTH_RADIUS_KM = 6371;
const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** Great-circle distance between two positions, in kilometres. */
export function distanceKm(from: Location, to: Location): number {
  const dLat = radians(to.latitude - from.latitude);
  const dLon = radians(to.longitude - from.longitude);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(from.latitude)) * Math.cos(radians(to.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Every configured relay with its budgets, load, health (silent, cut off from the mesh, or being drained) and its
 * machine's CPU and memory now.
 */
export async function relayStandings(db: Database, at: Moment, excludeGrant?: string): Promise<RelayStanding[]> {
  const { MOQ_RELAYS, MOQ_BUDGET } = useEnvironment().variables;
  const nodes = MOQ_RELAYS.map(relay => relay.node);
  // Whether a relay is cut off is judged without its links to silent ones, so those are read first.
  const health = silentNodes(db, at).then(async silent => ({
    silent,
    isolated: await isolatedNodes(db, at, nodes, silent)
  }));
  const [loads, { silent, isolated }, machines, draining] = await Promise.all([
    relayLoads(db, at, excludeGrant),
    health,
    machineStandings(db, new Date(at.now.getTime() - MEASURED_FRESH_MS)),
    drainingNodes(db)
  ]);
  return MOQ_RELAYS.map(relay => ({
    relay,
    load: loads.get(relay.node) ?? 0,
    soft: relay.capacity_kbps * MOQ_BUDGET.soft,
    hard: relay.capacity_kbps * MOQ_BUDGET.hard,
    silent: silent.has(relay.node),
    isolated: isolated.has(relay.node),
    drainingSince: draining.get(relay.node) ?? null,
    machine: machines.get(relay.node)
  }));
}

/** Whether placement takes a relay to be down: silent, or cut off from every other relay. */
const down = (standing: RelayStanding) => standing.silent || standing.isolated;

/**
 * How far down a relay is, for choosing among relays that are: one that answers (0), one that answers but is cut off from
 * the mesh (1), which still serves whoever is placed on it, ahead of a silent one (2), which may serve no one.
 */
const downness = (standing: RelayStanding) => (standing.silent ? 2 : standing.isolated ? 1 : 0);

/**
 * Choose the relay for a credential:
 *
 * 0. A renewal stays on the relay its holder's live session at the root is on (`request.held`), whatever its load (the
 *    session is already counted there), unless that relay is no longer configured, is down or is being drained.
 * 1. Relays being drained are passed over (unless every relay is). So are silent relays, and relays cut off from the
 *    rest of the mesh, whose broadcasts reach no other relay (unless every other relay is one of those: then a relay that
 *    still answers, though cut off, is placed on ahead of a silent one, and with every relay silent gatekeeper cannot
 *    tell, and places anyway).
 *
 * A relay is within a limit, soft or hard, while this credential keeps its traffic within that budget and its machine's
 * CPU and memory are within theirs (`limitedBy`).
 *
 * 2. A viewer goes to a relay already carrying its broadcast's publisher, nearest first, while that relay stays within
 *    its soft budget: a broadcast crosses to another relay once however many viewers it has there, but every viewer
 *    placed with it saves that crossing.
 * 3. Otherwise, the nearest relay (or with no location, the least loaded) that stays within its soft budget.
 * 4. Otherwise, the least loaded relay anywhere that stays within its hard budget.
 * 5. Otherwise, `relay_busy`, with a retry: existing streams keep their headroom rather than everything degrading.
 *
 * And the relays to try if that one cannot be reached, which every one of them admits the credential to: the rest,
 * those not drained first, then those that answer and are joined to the mesh, then those cut off, then the silent,
 * nearest first. Nothing is reserved on them: a session counts where it connects.
 */
export function chooseRelay(standings: RelayStanding[], request: PlacementRequest, publishers: Set<string>): Placement {
  const undrained = standings.filter(standing => standing.drainingSince === null);
  const candidates = undrained.length > 0 ? undrained : standings;
  const healthy = candidates.filter(standing => !down(standing));
  const answering = candidates.filter(standing => !standing.silent);
  const pool = healthy.length > 0 ? healthy : answering.length > 0 ? answering : candidates;
  const fraction = (standing: RelayStanding) => (standing.load + request.weightKbps) / standing.relay.capacity_kbps;
  const byLoad = (a: RelayStanding, b: RelayStanding) => fraction(a) - fraction(b);
  const nearest = (a: RelayStanding, b: RelayStanding) =>
    request.location === undefined
      ? byLoad(a, b)
      : distanceKm(request.location, a.relay) - distanceKm(request.location, b.relay) || byLoad(a, b);
  const within = (standing: RelayStanding, limit: 'soft' | 'hard') =>
    limitedBy(standing, limit, request.weightKbps) === undefined;
  const ordered = pool.toSorted(nearest);
  const held = standings.find(
    standing => standing.relay.node === request.held && standing.drainingSince === null && !down(standing)
  );
  const chosen =
    held ??
    (request.kind === 'viewer'
      ? ordered.find(standing => publishers.has(standing.relay.node) && within(standing, 'soft'))
      : undefined) ??
    ordered.find(standing => within(standing, 'soft')) ??
    pool.filter(standing => within(standing, 'hard')).toSorted(byLoad)[0];
  if (chosen === undefined) {
    throw new GatekeeperError('relay_busy', {
      retryAfter: useEnvironment().variables.MOQ_BUSY_RETRY_SECONDS,
      cause: `No relay has ${request.weightKbps} kbit/s within its hard budget and its machine's hard limits`
    });
  }
  const rest = standings.filter(standing => standing !== chosen);
  const drained = (standing: RelayStanding) => Number(standing.drainingSince !== null);
  const fallbacks = rest.toSorted((a, b) => drained(a) - drained(b) || downness(a) - downness(b) || nearest(a, b));
  return { relay: chosen.relay, fallbacks: fallbacks.map(standing => standing.relay), held: chosen === held };
}

/** Serialises placements, so two exchanges never both take the last of a relay's headroom. */
const PLACEMENT_LOCK = sql`select pg_advisory_xact_lock(hashtext('gatekeeper.placement'))`;

/**
 * Place a credential on a relay, within the caller's transaction, which then records the grant and its reservation
 * on that relay before the lock is released.
 */
export async function placeCredential(tx: Database, request: PlacementRequest): Promise<Placement> {
  await tx.execute(PLACEMENT_LOCK);
  const at = moment();
  const [standings, publishers] = await Promise.all([
    relayStandings(tx, at),
    request.kind === 'viewer' && request.tenantPrefix !== undefined
      ? publisherNodes(tx, at, request.root, request.tenantPrefix)
      : Promise.resolve(new Set<string>())
  ]);
  return chooseRelay(standings, request, publishers);
}
