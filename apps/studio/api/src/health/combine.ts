import {
  type Activity,
  type Finding,
  type Health,
  mostActive,
  type ReportedFinding,
  worstHealth
} from '@conservationtv/health';

// A subject's state from its reporters' opinions (src/health/organisation-host.ts): of those still fresh, the most
// active's activity, and the worst health of those that judged it (the `active` ones), with their findings. When none
// is fresh, the subject keeps what it had, and goes stale with the newest of them. Pure.

/** One reporter's opinion of a subject, as `reporter_opinion` keeps it. */
export interface KeptOpinion {
  reporterId: string;
  health: Health;
  activity: Activity;
  findings: Finding[];
  observedAt: Date;
  expiresAt: Date;
}

/** A subject's state, as its opinions combine to. */
export interface CombinedState {
  health: Health;
  activity: Activity;
  findings: ReportedFinding[];
  observedAt: Date;
  expiresAt: Date;
  contributingReporterIds: string[];
}

/** The state `opinions` combine to at `now`; undefined when there are none. */
export function combineOpinions(opinions: readonly KeptOpinion[], now: Date): CombinedState | undefined {
  if (opinions.length === 0) return undefined;
  const fresh = opinions.filter(opinion => opinion.expiresAt > now);
  const reporting = fresh.length > 0 ? fresh : opinions;
  // One reporter that is asked for it judges it, whatever another finds idle: only those opinions are of its health.
  const activity = mostActive(reporting.map(opinion => opinion.activity));
  const contributing = reporting.filter(opinion => opinion.activity === activity);
  const health = worstHealth(contributing.map(opinion => opinion.health));
  // What couldn't be judged, such as a relay that isn't published to, only says something when nothing could be.
  const findings: ReportedFinding[] = contributing.flatMap(({ reporterId, findings: theirs }) =>
    theirs
      .filter(finding => health === 'unknown' || finding.health !== 'unknown')
      .map(finding => ({ ...finding, reporterId }))
  );
  const observedAt = new Date(Math.max(...contributing.map(opinion => opinion.observedAt.getTime())));
  const expiresAt = new Date(Math.max(...contributing.map(opinion => opinion.expiresAt.getTime())));
  const contributingReporterIds = contributing.map(opinion => opinion.reporterId);
  return { health, activity, findings, observedAt, expiresAt, contributingReporterIds };
}
