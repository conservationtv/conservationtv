import { readBuildOutput } from '@cloudflare/build-output-utils';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, WorkerOptionsSchema } from 'miniflare';
import { sql } from 'drizzle-orm';
import { createPool, drizzle } from 'drizzle-orm/postgres';
import { exportJWK, generateKeyPair } from 'jose';
import type { Json } from '@conservationtv/versioned-api/server';
import type { Database } from '../../src/db/client.ts';
import { consumers } from '../../src/db/schema.ts';
import { tokenDigest } from '../../src/secrets.ts';

export const CONSUMER_TOKEN = 'consumer-test-token';
/** The namespace gatekeeper places the test consumer's MoQ roots beneath. */
export const CONSUMER_NAMESPACE = 'test';
/** Another consumer sharing the environment's relays. */
export const OTHER_CONSUMER = { namespace: 'other', token: 'other-consumer-test-token' };
/** The consumers every test starts with, as an administrator would set them. */
const CONSUMERS = [{ namespace: CONSUMER_NAMESPACE, token: CONSUMER_TOKEN }, OTHER_CONSUMER];
export const RELAY_TOKEN = 'relay-test-token';
export const MOQ_RELAY_TOKEN = 'e'.repeat(64);
export const MOQ_CLUSTER_TOKEN = 'c'.repeat(64);
export const MOQ_KEY_ID = 'controlplane-moq-test';

export interface TestDatabase {
  database: Database;
  /** Clear every table, leaving the test consumers. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** A pooled connection to `connectionString`, with the state tests reset between cases. */
export function connectTestDatabase(connectionString: string): TestDatabase {
  const pool = createPool(connectionString);
  const database: Database = drizzle({ client: pool });
  return {
    database,
    reset: async () => {
      await database.execute(
        sql`truncate moq_session_credentials, moq_sessions, relay_links, relay_traffic, relay_machines, relay_nodes, iroh_active_relay, usage, quotas, iroh_leases, grants, consumers cascade`
      );
      const now = new Date();
      await database.insert(consumers).values(
        await Promise.all(
          CONSUMERS.map(async ({ namespace, token }) => ({
            namespace,
            tokenDigest: await tokenDigest(token),
            createdAt: now,
            updatedAt: now,
            updatedBy: 'test'
          }))
        )
      );
    },
    close: () => pool.end()
  };
}

// Test-owned credentials supplied as secrets, with public-key verification independent of Worker internals.
const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
/** The control plane's MoQ signing key, as the Worker under test holds it: for tokens it signs for itself. */
export const MOQ_SIGNING_KEY = privateKey;
const signingKeys = JSON.stringify({
  active_kid: MOQ_KEY_ID,
  keys: [{ ...(await exportJWK(privateKey)), kid: MOQ_KEY_ID, alg: 'ES256', use: 'sig' }]
});

const { workers } = await readBuildOutput(fileURLToPath(new URL('../../', import.meta.url)));
const { config, bundleDir, assetsDir } = workers.default;
if (!bundleDir || !config.manifest) throw new Error('Run pnpm build before the Worker tests');
const { manifest, assets, ...settings } = config;
const modules = Object.fromEntries(
  await Promise.all(
    Object.entries(manifest.modules).map(async ([name, module]) => [
      name,
      { type: module.type, contents: await readFile(join(bundleDir, name)) }
    ])
  )
);
/** Where Miniflare serves the build's assets from: the build's own directory, with the Worker in front. */
interface AssetsLocation {
  directory: string;
  hasUserWorker: boolean;
}
type ServedAssets = NonNullable<typeof assets> & AssetsLocation;
/** The bundle's modules, read into memory. */
interface BuiltManifest {
  mainModule: string;
  modules: typeof modules;
}
/** What Miniflare needs of the build beyond its settings. */
interface BuiltParts {
  assets?: ServedAssets;
  manifest: BuiltManifest;
}
/** The built Worker, as Miniflare runs it. */
type BuiltWorker = typeof settings & BuiltParts;
const built: BuiltWorker = { ...settings, manifest: { mainModule: manifest.mainModule, modules } };
// The admin UI's static assets.
if (assets && assetsDir) built.assets = { ...assets, directory: assetsDir, hasUserWorker: true };

export interface TestWorker {
  verificationKey: Awaited<ReturnType<typeof generateKeyPair>>['publicKey'];
  request(path: string, init?: RequestInit): Promise<Response>;
  /**
   * Exchange `grant` as the consumer, or with another bearer token (`undefined` sends none), at the latest version of
   * `grants.exchange`.
   */
  exchange(grant: Json, token?: string | undefined): Promise<Response>;
  /** Exchange `grant` as the consumer at a given version of `grants.exchange`. */
  exchangeAt(version: number, grant: Json): Promise<Response>;
  /** Run the scheduled handler once, as its cron trigger would. */
  scheduled(): Promise<void>;
  /** Restart with current bindings, or replace overrides ({} restores test defaults). */
  restart(bindings?: WorkerOptions['bindings']): Promise<void>;
  close(): Promise<void>;
}

export interface WorkerOptions {
  /** Undefined retains the built deployment's value; an explicit string replaces it. */
  bindings?: Record<string, string | undefined>;
  /** The Postgres the Worker's Hyperdrive binding reaches: the run's test database (`inject('databaseUrl')`). */
  connectionString: string;
}

/** Boot the unmodified production bundle. Only deployment inputs are controlled. */
export async function startWorker(options: WorkerOptions): Promise<TestWorker> {
  // Apply deployment overrides to the build, connect local Postgres, and clean up if runtime startup fails.
  const start = async (overrides: WorkerOptions['bindings']) => {
    const env = { ...built.env };
    const hyperdrive = env.HYPERDRIVE;
    if (hyperdrive?.type !== 'hyperdrive') throw new Error('Build must declare the HYPERDRIVE binding');
    env.HYPERDRIVE = {
      ...hyperdrive,
      dev: { connectionString: options.connectionString }
    };
    const bindings = {
      MOQ_SIGNING_KEYS: signingKeys,
      IROH_RELAY_TOKEN: RELAY_TOKEN,
      MOQ_RELAY_TOKEN,
      MOQ_CLUSTER_TOKEN,
      ...overrides
    };
    for (const [name, value] of Object.entries(bindings)) {
      if (value !== undefined) env[name] = { type: 'text', value };
    }
    const runtime = new Miniflare({
      cf: false,
      telemetry: { enabled: false },
      // Serves /cdn-cgi/local/scheduled, which runs the scheduled handler as its cron trigger would.
      unsafeTriggerHandlers: true,
      workers: [WorkerOptionsSchema.parse({ config: { ...built, env } })]
    });
    try {
      await runtime.ready;
      return runtime;
    } catch (error) {
      await runtime.dispose();
      throw error;
    }
  };
  let bindings = options.bindings;
  let runtime = await start(bindings);
  const request = async (path: string, init?: RequestInit): Promise<Response> =>
    fetch(new URL(path, await runtime.ready), { redirect: 'manual', ...init });
  return {
    verificationKey: publicKey,
    request,
    exchange: (grant, ...token) => {
      const bearer = token.length ? token[0] : CONSUMER_TOKEN;
      const headers = new Headers({ 'content-type': 'application/json' });
      if (bearer !== undefined) headers.set('authorization', `Bearer ${bearer}`);
      return request('/grants/exchange', { method: 'POST', headers, body: JSON.stringify(grant) });
    },
    exchangeAt: (version, grant) =>
      request('/grants/exchange', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${CONSUMER_TOKEN}`,
          'operation-version': String(version)
        },
        body: JSON.stringify(grant)
      }),
    async scheduled() {
      const response = await request('/cdn-cgi/local/scheduled');
      if (!response.ok) throw new Error(`The scheduled run answered ${response.status}: ${await response.text()}`);
    },
    async restart(overrides = bindings) {
      await runtime.dispose();
      bindings = overrides;
      runtime = await start(bindings);
    },
    close: () => runtime.dispose()
  };
}
