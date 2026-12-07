import type { MetricDimensions } from '@conservationtv/reports';

/** The locale findings' summaries are written in: they are English sentences, so their numbers are too. */
export const FINDINGS_LOCALE = 'en';

export const HEALTHS = ['healthy', 'degraded', 'unhealthy', 'unknown'] as const;
export type Health = (typeof HEALTHS)[number];

export const ACTIVITIES = ['active', 'idle', 'off'] as const;
export type Activity = (typeof ACTIVITIES)[number];

const LIVELINESS = { off: 0, idle: 1, active: 2 } satisfies Record<Activity, number>;

/** The most active of `activities`: one part being asked for is the whole being asked for. `off` when there are none. */
export function mostActive(activities: Iterable<Activity>): Activity {
  let most: Activity = 'off';
  for (const activity of activities) if (LIVELINESS[activity] > LIVELINESS[most]) most = activity;
  return most;
}

const SEVERITY = { unknown: 0, healthy: 1, degraded: 2, unhealthy: 3 } satisfies Record<Health, number>;

export function isWorse(a: Health, b: Health): boolean {
  return SEVERITY[a] > SEVERITY[b];
}

/** The worst of `healths`: `unknown` only when none is known, and when there are none. */
export function worstHealth(healths: Iterable<Health>): Health {
  let worst: Health = 'unknown';
  for (const health of healths) if (isWorse(health, worst)) worst = health;
  return worst;
}

export interface Evidence {
  seriesId: string;
  dimensions: MetricDimensions;
  value: number;
}

export interface Finding {
  check: string;
  health: Health;
  summary: string;
  evidence: Evidence[];
}

export interface Consulted {
  metric: string;
  /** The seconds back it was read `over`. */
  read: number;
  seriesIds: string[];
}

export interface PendingHealth {
  health: Health;
  /** ISO 8601: when the evaluation first came to it. */
  since: string;
}

export interface OpinionState {
  findings: Finding[];
  consulted: Consulted[];
  /** ISO 8601: since when the opinion has held its health. */
  since: string;
  pending: PendingHealth | null;
}

/** A finding as a subject's combined state keeps it: whose opinion it came from. */
export interface ReportedFinding extends Finding {
  reporterId: string;
}

/** What a subject's combined state keeps beside its health: the findings of the opinions it was combined from. */
export interface SubjectHealthState {
  findings: ReportedFinding[];
}
