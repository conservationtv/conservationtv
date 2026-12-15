import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { relayLinks } from '../db/schema.ts';
import type { MoqRelay } from '../env/config.ts';
import { useEnvironment } from '../env/env.ts';
import { inNameOrder, sameUrl } from './peers.ts';

// Watching the MoQ relays' links. Each relay's internal listener answers `GET /nodes` with every peer it dials and
// the connections it holds to each: one with none is a peer that is down. The scheduled run reads every relay's and
// keeps what it said of each link (`relay_links`), which placement passes over relays cut off by (load.ts
// `isolatedNodes`) and the admin UI shows as the mesh. The listener does not listen to the internet: a stack reaches it
// through the machine's Cloudflare Tunnel, by a VPC service binding (`MACHINE_SERVICES`' `moq`), as it does Netdata.

/** Where the relay's internal listener is on its machine (fleet's relay configuration), as the tunnel reaches it. */
const INTERNAL_ORIGIN = 'http://127.0.0.1:9101';

/** How long a relay has to answer one read. */
const REQUEST_TIMEOUT_MS = 5_000;

/** A relay's internal listener: a GET of one of its paths. */
export interface RelayInternal {
  get(path: string): Promise<Response>;
}

/**
 * A relay's internal listener, or undefined where gatekeeper has no way to it. The listener answers only requests
 * whose `Host` is its own loopback address, which the tunnel reaches it by, so the URL names that address: a VPC
 * service takes its destination from the binding, and only the path and the `Host` from the URL. Without a binding,
 * `MOQ_INTERNAL_URLS` may name a base URL for it, for local development and tests.
 */
export function relayInternal(node: string): RelayInternal | undefined {
  const environment = useEnvironment();
  const binding = environment.variables.MACHINE_SERVICES.find(machine => machine.node === node)?.moq;
  const service = binding === undefined ? undefined : environment.privateService(binding);
  const signal = () => AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (service !== undefined) return { get: path => service.fetch(`${INTERNAL_ORIGIN}${path}`, { signal: signal() }) };
  const base = environment.variables.MOQ_INTERNAL_URLS.find(entry => entry.node === node)?.url;
  if (base === undefined) return undefined;
  return {
    get: path => fetch(new URL(path.replace(/^\/+/u, ''), base.endsWith('/') ? base : `${base}/`), { signal: signal() })
  };
}

/** `GET /nodes`: each peer the relay dials, by its URL, with its live connections. */
const NodesSchema = z.object({
  nodes: z.array(
    z.object({
      node: z.string(),
      connections: z.array(z.object({ id: z.number(), transport: z.string() })).default([]),
      last_connected_seconds_ago: z.number().nullable().default(null)
    })
  )
});
export type Nodes = z.output<typeof NodesSchema>;

/** What a relay said of one of its links. */
export interface LinkObservation {
  peer: string;
  connected: boolean;
  lastConnectedAt: Date | null;
}

/**
 * What `dialer`'s `/nodes` says of each link it should dial: every relay after it in name order. A peer it does not
 * list (it has not fetched its peer list yet, or dropped the peer) is not connected; a peer it lists that gatekeeper
 * does not know is left out.
 */
export function observedLinks(dialer: string, relays: readonly MoqRelay[], nodes: Nodes, at: Date): LinkObservation[] {
  const peers = inNameOrder(relays).filter(relay => relay.node.localeCompare(dialer) > 0);
  return peers.map(peer => {
    // The peer's entry, by URL: none, or one with no connections, is a link that is down; the seconds since it last
    // connected (null until it first has) date that connection.
    const entry = nodes.nodes.find(node => sameUrl(node.node, peer.url));
    const secondsAgo = entry?.last_connected_seconds_ago ?? null;
    return {
      peer: peer.node,
      connected: (entry?.connections.length ?? 0) > 0,
      lastConnectedAt: secondsAgo === null ? null : new Date(at.getTime() - secondsAgo * 1000)
    };
  });
}

/**
 * Record what a dialer said of its links. Only links gatekeeper has issued a token for are kept: the relay dials only
 * the peers its list gave it, each with its token.
 */
export async function recordLinks(db: Database, dialer: string, links: readonly LinkObservation[], at: Date) {
  for (const link of links) {
    await db
      .update(relayLinks)
      .set({ connected: link.connected, lastConnectedAt: link.lastConnectedAt, observedAt: at })
      .where(and(eq(relayLinks.dialer, dialer), eq(relayLinks.peer, link.peer)));
  }
}

/**
 * Read every relay's links. A relay that cannot be read keeps what it last said, which placement stops trusting once
 * it is old; the others are read regardless.
 */
export async function sampleLinks(): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  const relays = environment.variables.MOQ_RELAYS;
  if (relays.length <= 1) return;
  await Promise.all(
    relays.map(async relay => {
      const internal = relayInternal(relay.node);
      if (internal === undefined) return;
      try {
        const response = await internal.get('/nodes');
        if (!response.ok) throw new Error(`GET /nodes failed (${String(response.status)})`);
        const nodes = NodesSchema.parse(await response.json());
        const at = new Date(environment.clock());
        await recordLinks(db, relay.node, observedLinks(relay.node, relays, nodes, at), at);
      } catch (error) {
        console.warn(JSON.stringify({ event: 'relay_links_unread', node: relay.node, error: String(error) }));
      }
    })
  );
}
