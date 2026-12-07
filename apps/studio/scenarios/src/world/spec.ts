import type { NameStyle } from './names.ts';
import type { Range } from './rng.ts';

/** Chances (0–1) of each part of the topology being left half set up, as a real organisation's often is. */
export interface Gaps {
  cameraDisabled: number;
  cameraLocked: number;
  streamWithoutSource: number;
  networkWithoutActiveAgent: number;
  outputWithoutDevice: number;
  showUncomposed: number;
  forwardDisabled: number;
  gatewayTlsError: number;
}

/** The chance of each kind of root cause, per subject of that kind. */
export interface Outages {
  /** An agent stops reporting: it and everything it reports about go stale. */
  agent: number;
  camera: number;
  gateway: number;
  program: number;
  forward: number;
  channel: number;
}

export type OutageKind = keyof Outages;

/**
 * How the world is doing. Outages are root causes, each the chance of one subject of that kind failing; what depends
 * on a failure fails with it as it would for real (an agent that stops reporting takes the deliveries it runs stale
 * with it), and the studio API's own status rule then works out what is affected.
 */
export interface HealthSpec {
  outages: Outages;
  /** Exactly this many root causes of each kind, beside any the chances pick: for scenarios about one failure. */
  incidents: Partial<Record<OutageKind, number>>;
  degraded: number;
  stale: number;
  unreported: number;
}

export interface Fault {
  status?: number;
  delayMs?: number;
  hang?: boolean;
}

export interface Operating {
  streamCodes: number;
  /** A camera's stream delivered only through its site's own gateway, never to conservation.tv: no browser plays it. */
  siteOnlyStreams: number;
  /** A member who isn't an administrator let publish (`streamPublisher`). Administrators always may. */
  publishers: number;
  personalStreams: number;
  pushedLive: number;
  takeoverArmed: number;
  takeoverLive: number;
  outputInputGateways: number;
}

export interface WorldSpec {
  seed: string;
  /**
   * Whether the signed-in account administers the organisation, is a member let publish (`streamPublisher`), or is a
   * member who may not.
   */
  viewer: 'admin' | 'publisher' | 'member';
  names: NameStyle;
  /** The organisations the account is in; the first is the one the world is about. 0 for an account in none. */
  organisations: number;
  networks: number;
  agentsPerNetwork: Range;
  camerasPerNetwork: Range;
  streamsPerCamera: Range;
  gatewaysPerNetwork: Range;
  presetsPerCamera: Range;
  /**
   * Hosted relays (IRLrelays) on the internet: each holds one stream, published to it from outside. The first shared
   * pushed streams are each delivered to one, and nowhere else.
   */
  relays: number;
  shows: number;
  /** Each show's slot count (0–6). Null for as many as the cameras it was set up with (1–4), its lineup's first. */
  slotsPerShow: Range | null;
  pushedStreams: number;
  outputs: number;
  /**
   * The chance of each output being driven from outside the studio (`external` control) rather than following a show:
   * a way of running one, not a gap. It follows no show, and its controller plays any of the organisation's streams.
   * Every output is driven so in a world with no shows.
   */
  externalOutputs: number;
  channels: number;
  chatCommands: number;
  members: number;
  invitations: number;
  myInvitations: number;
  gaps: Gaps;
  operating: Operating;
  health: HealthSpec;
  /** Faults by operation ID, such as `organisations.topology.get`. */
  faults: Record<string, Fault>;
}

export const HEALTHY: HealthSpec = {
  outages: { agent: 0, camera: 0, gateway: 0, program: 0, forward: 0, channel: 0 },
  incidents: {},
  degraded: 0,
  stale: 0,
  unreported: 0
};

export const NO_GAPS: Gaps = {
  cameraDisabled: 0,
  cameraLocked: 0,
  streamWithoutSource: 0,
  networkWithoutActiveAgent: 0,
  outputWithoutDevice: 0,
  showUncomposed: 0,
  forwardDisabled: 0,
  gatewayTlsError: 0
};

export const NOT_OPERATING: Operating = {
  streamCodes: 0,
  siteOnlyStreams: 0,
  publishers: 0,
  personalStreams: 0,
  pushedLive: 0,
  takeoverArmed: 0,
  takeoverLive: 0,
  outputInputGateways: 0
};

export const BASE_SPEC: WorldSpec = {
  seed: 'base',
  viewer: 'admin',
  names: 'normal',
  organisations: 1,
  networks: 2,
  agentsPerNetwork: [1, 1],
  camerasPerNetwork: [2, 3],
  streamsPerCamera: [1, 1],
  gatewaysPerNetwork: [0, 1],
  presetsPerCamera: [0, 3],
  relays: 0,
  shows: 1,
  slotsPerShow: null,
  pushedStreams: 0,
  outputs: 1,
  externalOutputs: 0,
  channels: 1,
  chatCommands: 2,
  members: 2,
  invitations: 0,
  myInvitations: 0,
  gaps: NO_GAPS,
  operating: NOT_OPERATING,
  health: HEALTHY,
  faults: {}
};

/** A spec, partly overridden: `gaps`, `operating`, `health` and `health.outages` merge with what they override. */
export interface SpecOverrides extends Partial<Omit<WorldSpec, 'gaps' | 'operating' | 'health'>> {
  gaps?: Partial<Gaps>;
  operating?: Partial<Operating>;
  health?: HealthOverrides;
}

/** Health, partly overridden: the outages merge with the base's rather than replacing them. */
export interface HealthOverrides extends Partial<Omit<HealthSpec, 'outages' | 'incidents'>> {
  outages?: Partial<Outages>;
  incidents?: HealthSpec['incidents'];
}

export function specOf(base: WorldSpec, overrides: SpecOverrides): WorldSpec {
  return {
    ...base,
    ...overrides,
    gaps: { ...base.gaps, ...overrides.gaps },
    operating: { ...base.operating, ...overrides.operating },
    health: {
      ...base.health,
      ...overrides.health,
      outages: { ...base.health.outages, ...overrides.health?.outages },
      incidents: { ...base.health.incidents, ...overrides.health?.incidents }
    },
    faults: { ...base.faults, ...overrides.faults }
  };
}
