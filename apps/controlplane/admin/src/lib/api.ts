import { Client } from '@conservationtv/controlplane-sdk';

let client: Client | undefined = undefined;

/**
 * The generated control plane SDK, on the page's own origin: the gatekeeper Worker serves this app and its admin API
 * together, so Cloudflare Access's cookie rides along with every call and nothing else authenticates. Made on first
 * use, in the browser: the build renders index.html in Node, where there is no page origin. A versioned call made
 * before the handshake has succeeded handshakes itself, joining one in flight.
 */
export function adminApi(): Client {
  if (client === undefined) client = new Client({ baseUrl: window.location.origin });
  return client;
}
