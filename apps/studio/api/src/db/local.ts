// The ports docker-compose publishes Postgres and PgBouncer on. Overridable from the environment, so a second copy of
// the database (tools/ha-lab keeps one of its own) can run beside the usual one.
const postgresPort = process.env.STUDIO_LOCAL_POSTGRES_PORT ?? '5434';
const pooledPort = process.env.STUDIO_LOCAL_POOLED_PORT ?? '6434';

/** Direct Postgres connection for migrations and schema tooling, which need session semantics. */
export const LOCAL_ADMIN_DATABASE_URL = `postgres://studio:studio@localhost:${postgresPort}/studio`;

/** Local Hyperdrive does not pool: route request connections through docker-compose's PgBouncer instead. */
export const LOCAL_POOLED_ADMIN_DATABASE_URL = `postgres://studio:studio@localhost:${pooledPort}/studio`;
export const LOCAL_POOLED_APP_DATABASE_URL = `postgres://studio_app:studio_app@localhost:${pooledPort}/studio`;
