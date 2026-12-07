import type { JudgedBatch, OpinionUpdate } from './judge.ts';

// The health objects, as the environment reaches them (src/env/bindings.ts): one per reporting device, which judges
// its batches (src/health/reporter-host.ts), and one per organisation, which keeps its states and acts on them
// (src/health/organisation-host.ts).

export interface ReporterHealth {
  judge(batch: JudgedBatch): Promise<void>;
}

export interface OrganisationHealth {
  opinions(reporterId: string, updates: OpinionUpdate[]): Promise<void>;
  checkAlerts(): Promise<void>;
}

export interface HealthObjects {
  /** A reporting device's object, by the device's ID. */
  reporter(deviceId: string): ReporterHealth;
  /** An organisation's object, by its ID. */
  organisation(organisationId: string): OrganisationHealth;
}
