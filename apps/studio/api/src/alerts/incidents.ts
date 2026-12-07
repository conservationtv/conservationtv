import type { Affected, Problem } from '../health/status.ts';
import type { Topology } from '../routes/topology.ts';

// What an organisation's incidents become, from its status (src/health/status.ts): each failing problem, a root cause,
// is one incident about its subject. Pure: from the incidents not yet resolved and the problems now, the changes to make.
//
//   failing ──(OPEN_AFTER)──▶ open ──(well for RESOLVE_AFTER)──▶ resolved
//      │                       ▲  │
//      └─ well again: dropped  │  └─ failing again before then: still open
//                              └─ what it affects changes: a new revision
//
// Only failing problems are incidents: something degraded is still working. An incident waits OPEN_AFTER before it
// opens, so a blip (an agent restarting, a camera's stream reconnecting) sends nothing, and stays open until its
// subject has been well for RESOLVE_AFTER, so one that flaps is one incident rather than many. Its reasons are kept up
// to date as it goes, but only opening, a change in what it affects and resolving are revisions, which alerts are sent
// for: reasons carry numbers that change on every report.

export const INCIDENT_STATES = ['pending', 'open', 'resolved'] as const;
/**
 * `pending` while something has been failing for less long than an incident takes to open (no alert is sent, and it
 * is forgotten if it recovers); `open` once it has; `resolved` once it has been well again for long enough.
 */
export type IncidentState = (typeof INCIDENT_STATES)[number];

/** How long something must have been failing for its incident to open. */
export const OPEN_AFTER_MS = 60_000;
/** How long an open incident's subject must have been well for it to resolve. */
export const RESOLVE_AFTER_MS = 120_000;

/** An incident not yet resolved, as the reconciliation reads it. */
export interface UnresolvedIncident {
  id: string;
  subjectId: string;
  state: Exclude<IncidentState, 'resolved'>;
  affects: Affected[];
  firstSeenAt: Date;
  /** When an open incident's subject was first found well again, while it stays well. */
  wellSince: Date | null;
}

/** A failing problem, as an incident keeps it: with the network its subject is on, if any. */
export interface Failing {
  subjectId: string;
  kind: string;
  name: string;
  networkId: string | null;
  reasons: string[];
  affects: Affected[];
}

/** Found failing with no incident yet: a pending one. */
export interface BeginIncident {
  type: 'begin';
  failing: Failing;
}

/**
 * Still failing: keep what it is now, open it once it has been failing long enough, and revise it when it opens or
 * what it affects changes.
 */
export interface RefreshIncident {
  type: 'refresh';
  id: string;
  failing: Failing;
  open: boolean;
  revise: boolean;
}

/** A pending incident whose subject is well again before it opened: forgotten, never alerted. */
export interface DropIncident {
  type: 'drop';
  id: string;
}

/** An open incident whose subject has just been found well: it resolves if it stays so. */
export interface RecoverIncident {
  type: 'recover';
  id: string;
}

/** An open incident whose subject has been well for long enough. */
export interface ResolveIncident {
  type: 'resolve';
  id: string;
}

export type IncidentChange = BeginIncident | RefreshIncident | DropIncident | RecoverIncident | ResolveIncident;

/** The failing problems among `problems`: what incidents are about. */
export function failingOf(problems: readonly Problem[], networkOf: (subjectId: string) => string | null): Failing[] {
  return problems
    .filter(problem => problem.status === 'failing')
    .map(({ subjectId, kind, name, reasons, affects }) => ({
      subjectId,
      kind,
      name,
      networkId: networkOf(subjectId),
      reasons,
      affects
    }));
}

/** Whether two lists of what is affected name the same things, in any order. */
function sameAffected(left: readonly Affected[], right: readonly Affected[]): boolean {
  const key = (affected: Affected) => `${affected.kind}:${affected.id}`;
  const keys = new Set(left.map(key));
  return left.length === right.length && right.every(affected => keys.has(key(affected)));
}

/** What to change, given the incidents not yet resolved and what is failing at `now`. */
export function reconcileIncidents(
  unresolved: readonly UnresolvedIncident[],
  failing: readonly Failing[],
  now: Date
): IncidentChange[] {
  const bySubject = new Map(unresolved.map(incident => [incident.subjectId, incident]));
  const changes: IncidentChange[] = [];
  for (const found of failing) {
    const incident = bySubject.get(found.subjectId);
    if (incident === undefined) {
      changes.push({ type: 'begin', failing: found });
      continue;
    }
    bySubject.delete(found.subjectId);
    const opens = incident.state === 'pending' && now.getTime() - incident.firstSeenAt.getTime() >= OPEN_AFTER_MS;
    const changed = incident.state === 'open' && !sameAffected(incident.affects, found.affects);
    changes.push({ type: 'refresh', id: incident.id, failing: found, open: opens, revise: changed });
  }
  // What is no longer failing: forgotten while pending; once open, noted as well, and resolved once well for long
  // enough. How long is counted from when a check first found it well, so it needs no check while it is failing.
  for (const incident of bySubject.values()) {
    if (incident.state === 'pending') changes.push({ type: 'drop', id: incident.id });
    else if (incident.wellSince === null) changes.push({ type: 'recover', id: incident.id });
    else if (now.getTime() - incident.wellSince.getTime() >= RESOLVE_AFTER_MS)
      changes.push({ type: 'resolve', id: incident.id });
  }
  return changes;
}

/** How long an open incident that is still failing goes unchecked: its name and what it affects are kept up to date. */
export const FAILING_RECHECK_MS = 10 * 60_000;

/**
 * When the incidents not yet resolved, as they are after a check at `now`, next need checking whatever changes: a
 * pending one when it would open, a recovering one when it would resolve, and a failing one every little while.
 * Undefined when there are none. Anything else is checked when it changes (src/health/organisation-host.ts).
 */
export function nextCheckOf(unresolved: readonly UnresolvedIncident[], now: Date): number | undefined {
  const times = unresolved.map(incident => {
    if (incident.state === 'pending') return incident.firstSeenAt.getTime() + OPEN_AFTER_MS;
    if (incident.wellSince !== null) return incident.wellSince.getTime() + RESOLVE_AFTER_MS;
    return now.getTime() + FAILING_RECHECK_MS;
  });
  return times.length === 0 ? undefined : Math.min(...times);
}

/** What placing a subject on a network reads of the topology. */
export type Placement = Pick<Topology, 'devices' | 'gateways' | 'streams' | 'outputs'>;

/**
 * The network a subject is on, if any: a device's own; a delivery's gateway's, or else its publisher's or its stream's
 * source's, which is where what it carries comes from; and an output's parts', its agent's. A channel is on the
 * internet. Each part of an output is listed under its own subject ID, beside the exposures', and a device is looked up
 * by its own.
 */
export function networkOf(placement: Placement): (subjectId: string) => string | null {
  const deviceNetwork = new Map(placement.devices.map(device => [device.id, device.networkId]));
  const gatewayNetwork = new Map(placement.gateways.map(gateway => [gateway.id, gateway.networkId]));
  const of = (deviceId: string | null | undefined) =>
    deviceId === null || deviceId === undefined ? null : (deviceNetwork.get(deviceId) ?? null);
  const networks = new Map<string, string | null>();
  for (const stream of placement.streams)
    for (const exposure of stream.exposures)
      networks.set(
        `exposure:${exposure.id}`,
        gatewayNetwork.get(exposure.gatewayId) ?? of(exposure.publisherDeviceId) ?? of(stream.sourceDeviceId)
      );
  for (const output of placement.outputs) {
    // Every part of an output runs on its agent, so is on the agent's network: none while it has no agent.
    const network = of(output.device?.deviceId);
    networks.set(`program:${output.id}`, network);
    for (const forward of output.forwards) networks.set(`forward:${forward.id}`, network);
    for (const preview of output.previews) networks.set(`preview:${preview.id}`, network);
    for (const recorder of output.recorders) networks.set(`recorder:${recorder.id}`, network);
  }
  return subjectId => {
    if (subjectId.startsWith('device:')) return of(subjectId.slice('device:'.length));
    return networks.get(subjectId) ?? null;
  };
}

/** Whether a destination narrowed to `networkIds` (null for none) is sent an incident on `networkId`. */
export function reaches(networkIds: readonly string[] | null, networkId: string | null): boolean {
  if (networkIds === null) return true;
  return networkId !== null && networkIds.includes(networkId);
}
