import { user } from '@conservationtv/umbrella';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { authorization } from '../src/access.ts';
import { LOCAL_ADMIN_DATABASE_URL } from '../src/db/local.ts';
import { globalAdmin } from '../src/db/roles.ts';
import { users } from '../src/db/schema.ts';

// `pnpm grant:global-admin <email>`: makes an account that has signed in a global administrator, who may create and
// delete organisations. On the local database, or the one DATABASE_URL names, as its owning role. Granting it again
// changes nothing.
const email = process.argv[2]?.toLowerCase();
if (!email) throw new Error('Usage: grant-global-admin.ts <email>');

const client = new Client({ connectionString: process.env.DATABASE_URL ?? LOCAL_ADMIN_DATABASE_URL });
await client.connect();
try {
  const db = drizzle({ client });
  const [account] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (!account) throw new Error(`No account has the email ${email}: sign in with it first`);
  await authorization
    .access(db)
    .root()
    .grant({ principal: user(account.id), role: globalAdmin });
  console.log(`${email} is a global administrator`);
} finally {
  await client.end();
}
