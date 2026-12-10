import { lt } from 'drizzle-orm';
import { irohLeases } from './db/schema.ts';
import { useEnvironment } from './env/env.ts';
import { sweepLostSessions } from './ledger/sessions.ts';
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
 * The scheduled run: sessions relays stopped revalidating are closed as lost, each relay's traffic and links are
 * sampled, the Iroh relays' shared name is kept on one that answers, and long-expired leases purged.
 */
export async function maintain(): Promise<void> {
  const lost = await sweepLostSessions();
  if (lost > 0) console.info(JSON.stringify({ event: 'moq_sessions_lost', count: lost }));
  await Promise.all([sampleRelayTraffic(), sampleMachines(), sampleLinks()]);
  await keepIrohRelayAnswering();
  await purgeExpiredState();
}
