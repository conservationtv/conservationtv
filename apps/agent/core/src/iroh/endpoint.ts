import { setTimeout as sleep } from 'node:timers/promises';
import type { IrohSession } from '@conservationtv/studio-sdk';
import { Endpoint, RelayMap, RelayMode, type EndpointBuilder } from '@number0/iroh';
import { ALPN } from '@strangecyan/iroh-http-node';
import type { AgentConfiguration } from '../config.ts';
import { useStudio } from '../studio.ts';
import { requestIrohSession } from './lease.ts';

// A conservation.tv agent's endpoint uses only its session's relay, with no address lookup: dialers reach it at its
// endpoint ID on that relay, since every device is given the same one. A direct agent uses n0's defaults: its public
// relays, and publishing its address to n0's DNS server for dialers to look up.
//
// The session's lease admits the endpoint to the relay, and is renewed for as long as the agent serves (lease.ts).
//
// TODO: Fail over when the relay stops working. iroh reports each home relay's connection state
//   (`Endpoint::home_relay_status`), but the Node binding's `watchHomeRelay` passes only the URLs, dropping
//   `is_connected`; expose it (upstream, or in a fork). Then, disconnected for longer than a threshold, report it
//   through `reports.submit` and ask for a new session. On a new relay, swap it in place with `insertRelay` and
//   `removeRelay`: the endpoint, its ID and the server stay up.

/** How long the relay gets to accept the endpoint before starting fails: an unreachable relay never says so. */
const ONLINE_TIMEOUT_MS = 15_000;

/**
 * The endpoint's builder, the relays it will use, as errors name them, and the one relay other devices are found on,
 * with the session that leases the endpoint there.
 */
interface Plan {
  builder: EndpointBuilder;
  relays: string;
  relayUrl: string | undefined;
  session: IrohSession | undefined;
}

/**
 * The agent's bound endpoint, and the relay the organisation's other devices are found on, with the session that
 * leases the endpoint there, when it has one.
 */
export interface BoundEndpoint {
  endpoint: Endpoint;
  relayUrl: string | undefined;
  session: IrohSession | undefined;
}

/** A conservation.tv agent's endpoint, on its session's relay alone; a direct agent's, with n0's defaults. */
async function plan(config: AgentConfiguration): Promise<Plan> {
  const builder = Endpoint.builder();
  if (config.type === 'direct') {
    builder.applyN0();
    return { builder, relays: "n0's relays", relayUrl: undefined, session: undefined };
  }
  const studio = useStudio();
  const session = await requestIrohSession(studio);
  const { relay } = session;
  const relays = RelayMap.empty();
  relays.insert(relay);
  builder.applyMinimal();
  builder.relayMode(RelayMode.custom(relays));
  return { builder, relays: `The relay ${relay.url}`, relayUrl: relay.url, session };
}

/** Start an iroh session, and bind the agent's endpoint, accepting HTTP over iroh. */
export async function createEndpoint(config: AgentConfiguration): Promise<BoundEndpoint> {
  const { builder, relayUrl, session } = await plan(config);
  builder.secretKey(Array.from(config.secretKey));
  builder.alpns([ALPN]);
  const endpoint = await builder.bind();
  return { endpoint, relayUrl, session };
}

export async function connectWithEndpoint(endpoint: Endpoint): Promise<Endpoint> {
  try {
    await waitUntilOnline(endpoint);
    return endpoint;
  } catch (error) {
    await endpoint.close();
    throw error;
  }
}

/** Resolve once the endpoint is connected to a relay, so it can be dialled; fail if that takes too long. */
async function waitUntilOnline(endpoint: Endpoint) {
  const timeout = new AbortController();
  const expired = sleep(ONLINE_TIMEOUT_MS, undefined, { signal: timeout.signal }).then(() => {
    throw new Error(`Relay did not accept the endpoint within ${ONLINE_TIMEOUT_MS / 1000}s`);
  });
  try {
    await Promise.race([endpoint.online(), expired]);
  } finally {
    timeout.abort();
    expired.catch(() => undefined);
  }
}
