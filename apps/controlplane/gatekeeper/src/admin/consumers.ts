import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { consumers } from '../db/schema.ts';
import { useEnvironment } from '../env/env.ts';
import { GatekeeperError } from '../errors.ts';
import { tokenDigest } from '../secrets.ts';

/** A consumer token: at least 32 characters, such as Pulumi's 32 random bytes in hex. */
export const ConsumerTokenSchema = z
  .string()
  .min(32)
  .max(512)
  .regex(/^[\x21-\x7e]+$/u, 'Expected printable ASCII without spaces');
export type ConsumerToken = z.output<typeof ConsumerTokenSchema>;

const timestamp = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/u, 'Z');

function consumerRecord(row: typeof consumers.$inferSelect) {
  return {
    namespace: row.namespace,
    created_at: timestamp(row.createdAt),
    updated_at: timestamp(row.updatedAt),
    updated_by: row.updatedBy,
    suspended_at: row.suspendedAt === null ? null : timestamp(row.suspendedAt)
  };
}

/** The environment's consumers. Tokens are never returned: only their digests are kept. */
export async function listConsumers() {
  const db = await useEnvironment().database();
  const rows = await db.select().from(consumers).orderBy(asc(consumers.namespace));
  return rows.map(consumerRecord);
}

/**
 * Create the consumer, or replace its token: the old token stops working at once. Setting the token it already has
 * changes nothing, so Pulumi can apply it on every release. A suspended consumer stays suspended.
 */
export async function setConsumer(namespace: string, token: string, by: string) {
  const db = await useEnvironment().database();
  const now = new Date(useEnvironment().clock());
  const digest = await tokenDigest(token);
  const [existing] = await db.select().from(consumers).where(eq(consumers.namespace, namespace)).limit(1);
  if (existing?.tokenDigest === digest) return { consumer: consumerRecord(existing), changed: false };
  const [owner] = await db
    .select({ namespace: consumers.namespace })
    .from(consumers)
    .where(eq(consumers.tokenDigest, digest));
  // Two consumers can never share a token: it would decide which namespace an exchange is for.
  if (owner !== undefined) throw new GatekeeperError('conflict', { cause: `The token is ${owner.namespace}'s` });
  const [row] = await db
    .insert(consumers)
    .values({ namespace, tokenDigest: digest, createdAt: now, updatedAt: now, updatedBy: by })
    .onConflictDoUpdate({ target: consumers.namespace, set: { tokenDigest: digest, updatedAt: now, updatedBy: by } })
    .returning();
  if (row === undefined) throw new Error('The consumer just set is missing');
  console.info(JSON.stringify({ event: 'consumer_set', namespace, created: existing === undefined, by }));
  return { consumer: consumerRecord(row), changed: true };
}

/** Suspend the consumer (its token is refused until it is resumed), or resume it. */
export async function suspendConsumer(namespace: string, suspended: boolean, by: string) {
  const db = await useEnvironment().database();
  const now = new Date(useEnvironment().clock());
  const [row] = await db
    .update(consumers)
    .set({ suspendedAt: suspended ? now : null, updatedAt: now, updatedBy: by })
    .where(eq(consumers.namespace, namespace))
    .returning();
  if (row === undefined) throw new GatekeeperError('not_found');
  console.info(JSON.stringify({ event: suspended ? 'consumer_suspended' : 'consumer_resumed', namespace, by }));
  return consumerRecord(row);
}

/** Remove the consumer: its token stops working. Its grants, sessions and usage are kept. */
export async function deleteConsumer(namespace: string, by: string): Promise<void> {
  const db = await useEnvironment().database();
  const deleted = await db.delete(consumers).where(eq(consumers.namespace, namespace)).returning();
  if (deleted.length === 0) throw new GatekeeperError('not_found');
  console.info(JSON.stringify({ event: 'consumer_deleted', namespace, by }));
}
