import { bearer, Client, type GrantExchangeInput, type GrantExchangeOutput } from '@conservationtv/controlplane-sdk';
import type { GrantExchangeV1Output } from '@conservationtv/controlplane-sdk/versions';
import {
  connectTestDatabase,
  CONSUMER_TOKEN,
  startWorker,
  exampleGrant,
  MIGRATIONS_FOLDER,
  type TestDatabase
} from '@conservationtv/gatekeeper/testing';
import { serve, type ServerType } from '@hono/node-server';
import { request as httpRequest } from 'node:http';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { migrate } from 'drizzle-orm/postgres/migrator';

/** How relay containers reach services on the host: Docker Desktop resolves it natively, Linux via `host-gateway`. */
export const DOCKER_HOST = 'host.docker.internal';
export const DOCKER_HOST_ENTRY = { host: DOCKER_HOST, ipAddress: 'host-gateway' };

export type ExampleGrant = ReturnType<typeof exampleGrant>;

/** A grant at `grants.exchange` v2, with what its MoQ sessions carry and where their holder is. */
export type GrantV2 = GrantExchangeInput;

/** One relay callout as the gatekeeper saw and answered it. */
export interface RelayCallout {
  path: string;
  status: number;
  headers: Headers;
  body: string;
  /** What gatekeeper answered: a grant, or a refusal with its `reason`. */
  response: string;
}

/** A relay's peer-list fetch as the gatekeeper saw and answered it. */
export interface PeerListFetch {
  /** The `node` parameters, in order: fleet's own, then the one moq-relay appends. */
  nodes: string[];
  status: number;
  response: string;
}

/** Where a relay's internal listener is forwarded to, as the test process reaches it. */
export interface InternalTarget {
  host: string;
  port: number;
}

/** What the gatekeeper is started with beside its bindings. */
export interface GatekeeperOptions {
  /**
   * Relays whose internal listener (`/nodes`) gatekeeper reads through this host's forwarder, once each is registered
   * (`registerInternal`): `MOQ_INTERNAL_URLS`, as a stack reads them through its tunnel.
   */
  internalNodes?: readonly string[];
}

export interface GatekeeperServer {
  /** The gatekeeper as relay containers address it. */
  containerUrl: string;
  database: TestDatabase;
  callouts: RelayCallout[];
  /** Every peer-list fetch (`GET /relays/moq/peers`). */
  peerLists: PeerListFetch[];
  /** Where gatekeeper reaches `node`'s internal listener, now that it has started. */
  registerInternal(node: string, target: InternalTarget): void;
  /** Run the scheduled handler once, as its cron trigger would. */
  scheduled(): Promise<void>;
  /** The SDK as the test consumer. */
  client: Client;
  /** Exchange `grant` as the consumer, through the SDK, at `grants.exchange` v1. */
  exchange(grant: ExampleGrant): Promise<GrantExchangeV1Output>;
  /** Exchange `grant` as the consumer at the latest `grants.exchange`, placing its MoQ credential. */
  exchangeLatest(grant: GrantV2): Promise<GrantExchangeOutput>;
  /** Clear state and start a fresh Worker isolate. */
  reset(): Promise<void>;
  stop(): Promise<void>;
}

function listen(fetch: (request: Request) => Promise<Response>): Promise<ServerType> {
  return new Promise(resolve => {
    const server = serve({ fetch, hostname: '0.0.0.0', port: 0 }, () => resolve(server));
  });
}

/** The path a relay's internal listener is forwarded beneath: `/internal/<node>/<path>`. */
const INTERNAL_PATH = /^\/internal\/([^/]+)(\/.*)$/u;

/**
 * GET `path` from a relay's internal listener through its forwarder. The listener answers only requests whose `Host` is
 * its own loopback address, which the forwarder reaches it by, as a stack's tunnel does: so that is the `Host` sent.
 */
function readInternal(target: InternalTarget, path: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      { host: target.host, port: target.port, path, headers: { host: '127.0.0.1:9101' } },
      incoming => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('end', () =>
          resolve(
            new Response(Buffer.concat(chunks), {
              status: incoming.statusCode ?? 502,
              headers: { 'content-type': incoming.headers['content-type'] ?? 'application/json' }
            })
          )
        );
      }
    );
    outgoing.on('error', reject);
    outgoing.end();
  });
}

/**
 * Forward relay traffic to the production Worker bundle running in workerd, backed by container Postgres.
 * This host listener records callouts and peer-list fetches; all request handling runs through the Worker's real
 * entrypoint. It also forwards the Worker's reads of relays' internal listeners, which a stack makes through each
 * machine's tunnel.
 */
export async function startGatekeeper(
  bindings: Record<string, string> = {},
  options: GatekeeperOptions = {}
): Promise<GatekeeperServer> {
  const postgres = await new PostgreSqlContainer('postgres:18-alpine').start();
  const database = connectTestDatabase(postgres.getConnectionUri());
  await migrate(database.database, { migrationsFolder: MIGRATIONS_FOLDER });
  await database.reset();
  const callouts: RelayCallout[] = [];
  const peerLists: PeerListFetch[] = [];
  const internals = new Map<string, InternalTarget>();
  // The Worker starts once this listener has a port, which its internal URLs name.
  let worker: Awaited<ReturnType<typeof startWorker>> | undefined = undefined;

  const server = await listen(async request => {
    const { pathname, search, searchParams } = new URL(request.url);
    const internal = INTERNAL_PATH.exec(pathname);
    if (internal !== null) {
      const target = internals.get(internal[1] ?? '');
      return target === undefined ? new Response(null, { status: 404 }) : readInternal(target, internal[2] ?? '/');
    }
    if (worker === undefined) return new Response(null, { status: 503 });
    const body = await request.text();
    const response = await worker.request(pathname + search, {
      method: request.method,
      // Node fetch decompresses responses; request plain bytes so forwarding their headers stays correct.
      headers: { ...Object.fromEntries(request.headers), 'accept-encoding': 'identity' },
      body: request.body ? body : undefined
    });
    if (pathname === '/relays/moq/peers') {
      peerLists.push({
        nodes: searchParams.getAll('node'),
        status: response.status,
        response: await response.clone().text()
      });
    } else if (pathname.startsWith('/relays/')) {
      const answer = await response.clone().text();
      callouts.push({ path: pathname, status: response.status, headers: request.headers, body, response: answer });
    }
    return response;
  });

  const info = server.address();
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- Node returns an address object, a Unix socket path, or null.
  if (!info || typeof info === 'string') throw new Error('Expecting a AddressInfo object rather than a string.');
  const port = info.port;
  const internalUrls = (options.internalNodes ?? []).map(node => ({
    node,
    url: `http://127.0.0.1:${String(port)}/internal/${node}/`
  }));
  const started = await startWorker({
    connectionString: postgres.getConnectionUri(),
    bindings: { MOQ_INTERNAL_URLS: JSON.stringify(internalUrls), ...bindings }
  });
  worker = started;
  const client = new Client({ baseUrl: `http://127.0.0.1:${port}`, auth: bearer(CONSUMER_TOKEN) });
  await client.handshake();

  return {
    containerUrl: `http://${DOCKER_HOST}:${port}`,
    database,
    callouts,
    peerLists,
    registerInternal: (node, target) => internals.set(node, target),
    scheduled: () => started.scheduled(),
    client,
    async exchange(grant) {
      const result = await client.grants.exchange.v1(grant);
      if (result instanceof Error) throw result;
      return result;
    },
    async exchangeLatest(grant) {
      const result = await client.grants.exchange.v2(grant);
      if (result instanceof Error) throw result;
      return result;
    },
    async reset() {
      await started.restart();
      await database.reset();
      callouts.length = 0;
      peerLists.length = 0;
    },
    async stop() {
      await new Promise(resolve => server.close(resolve));
      await started.close();
      await database.close();
      await postgres.stop();
    }
  };
}
