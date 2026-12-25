import { lt } from 'drizzle-orm';
import { irohLeases } from './db/schema.ts';
import { useEnvironment } from './env/env.ts';
import { keepIrohRelayAnswering } from './relays/iroh-active.ts';
import { sampleLinks } from './relays/links.ts';
import { sampleMachines } from './relays/machines.ts';
import { sampleRelayTraffic } from './relays/traffic.ts';

/** How long expired leases are kept for investigation. Grants, the audit record, are kept. */
const LEASE_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Remove long-expired leases. */
export async function purgeExpiredState(): Promise<void> {
  const now = useEnvironment().clock();
  const db = await useEnvironment().database();
  await db.delete(irohLeases).where(lt(irohLeases.expiresAt, new Date(now - LEASE_RETENTION_MS)));
}

/**
 * The scheduled run: each relay's machine, links and traffic are sampled, the Iroh relays' shared name is kept on one
 * that answers, and long-expired leases purged. Observations and garbage collection only: no decision waits on this
 * run to write a conclusion (a session's liveness, a relay's silence), which every read works out for itself.
 */
export async function maintain(): Promise<void> {
  // These finish before traffic is metered: the run has one connection, so their writes would join its transactions.
  await Promise.all([sampleMachines(), sampleLinks()]);
  await sampleRelayTraffic();
  await keepIrohRelayAnswering();
  await purgeExpiredState();
}
