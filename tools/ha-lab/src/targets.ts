import { expect } from 'vitest';

import type { TrialRecord } from './trial.ts';

// What on-prem HA is to achieve: whatever one machine or process on the site does, the programme is out for no more
// than MAX_DOWNTIME seconds, with nobody acting. Soft expectations, so one trial's miss doesn't hide the rest; the
// records hold the measurements either way.

export const MAX_DOWNTIME = 30;

/** The programme was out for no more than MAX_DOWNTIME seconds, start to finish. */
export function expectAvailable(records: TrialRecord[], label: string) {
  for (const r of records) {
    expect.soft(r.downtime, `${label}: trial ${r.trial} never recovered`).not.toBeNull();
    if (r.downtime !== null)
      expect.soft(r.downtime, `${label}: trial ${r.trial} downtime (s)`).toBeLessThanOrEqual(MAX_DOWNTIME);
  }
}

/**
 * What has no standby (a camera, the site's one uplink) can't be kept up through its own outage: the programme is
 * whole again within MAX_DOWNTIME seconds of its return.
 */
export function expectBackAfterRestore(records: TrialRecord[], label: string) {
  for (const r of records) {
    expect.soft(r.recoveredAfterRestore, `${label}: trial ${r.trial} never recovered`).not.toBeNull();
    if (r.recoveredAfterRestore !== null)
      expect
        .soft(r.recoveredAfterRestore, `${label}: trial ${r.trial} recovery after the cause was undone (s)`)
        .toBeLessThanOrEqual(MAX_DOWNTIME);
  }
}
