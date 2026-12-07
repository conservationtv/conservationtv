import { createPool, drizzle } from 'drizzle-orm/postgres';
import { consumers } from '../src/db/schema.ts';
import { LOCAL_DATABASE_URL } from '../src/db/local.ts';
import { tokenDigest } from '../src/secrets.ts';

const LOCAL_CONSUMER = { namespace: 'local', token: 'local-consumer-token' };

const pool = createPool(process.env.DATABASE_URL ?? LOCAL_DATABASE_URL);
try {
  const now = new Date();
  const digest = await tokenDigest(LOCAL_CONSUMER.token);
  await drizzle({ client: pool })
    .insert(consumers)
    .values({
      namespace: LOCAL_CONSUMER.namespace,
      tokenDigest: digest,
      createdAt: now,
      updatedAt: now,
      updatedBy: 'seed'
    })
    .onConflictDoUpdate({
      target: consumers.namespace,
      set: { tokenDigest: digest, updatedAt: now, suspendedAt: null }
    });
  console.log(`Consumer ${LOCAL_CONSUMER.namespace} is set`);
} finally {
  await pool.end();
}
