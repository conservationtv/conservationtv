import { lt } from 'drizzle-orm';
import { irohLeases } from './db/schema.ts';
import { useEnvironment } from './env/env.ts';
import { sweepLostSessions } from './ledger/sessions.ts';
import { keepIrohRelayAnswering } from './relays/iroh-active.ts';
import { sampleRelayTraffic } from './relays/traffic.ts';

const LEASE_RETENTION_MS = 24 * 60 * 60 * 1000;

export async function purgeExpiredState(): Promise<void> {
  const now = useEnvironment().clock();
  const db = await useEnvironment().database();
  await db.delete(irohLeases).where(lt(irohLeases.expiresAt, new Date(now - LEASE_RETENTION_MS)));
}

export async function maintain(): Promise<void> {
  const lost = await sweepLostSessions();
  if (lost > 0) console.info(JSON.stringify({ event: 'moq_sessions_lost', count: lost }));
  await sampleRelayTraffic();
  await keepIrohRelayAnswering();
  await purgeExpiredState();
}
