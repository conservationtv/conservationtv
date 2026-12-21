import type { JudgedBatch, OpinionUpdate } from './judge.ts';

// The health objects, as the environment reaches them (src/env/bindings.ts): one per reporting device, which judges
// its batches (src/health/reporter-host.ts), and one per organisation, which keeps its states and acts on them
// (src/health/organisation-host.ts).

export interface ReporterHealth {
  judge(batch: JudgedBatch): Promise<void>;
  /** Forget what was sent of each subject, so its next opinion is news: its reporter was gone, and they were ended. */
  forget(): Promise<void>;
}

export interface OrganisationHealth {
  opinions(reporterId: string, updates: OpinionUpdate[]): Promise<void>;
  /** The reporter stopped reporting about `subjectIds`: its opinions of them end now. */
  retired(reporterId: string, subjectIds: string[]): Promise<void>;
  /** The device has gone, unheard since `since` (milliseconds since the epoch): everything it said ends then. */
  gone(deviceId: string, since: number): Promise<void>;
  /** Notice what has lapsed by itself, if anything was due to. */
  look(): Promise<void>;
}

export interface HealthObjects {
  /** A reporting device's object, by the device's ID. */
  reporter(deviceId: string): ReporterHealth;
  /** An organisation's object, by its ID. */
  organisation(organisationId: string): OrganisationHealth;
}
