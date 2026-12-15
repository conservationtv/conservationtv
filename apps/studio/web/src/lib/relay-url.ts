/** Where a MoQ connection is dialled, as the API describes it: the relay, the path on it, and the token that admits. */
export interface RelayDial {
  relay: string;
  path: string;
  token?: string;
  /** `path` for a relay that reads its token as the end of the URL's path; left out for one that reads `?jwt=`. */
  tokenIn?: 'path';
}

/**
 * The relay URL to dial at the connection's path, carrying its token as the relay reads it, as the agent dials it
 * too: as `?jwt=`, or, for a relay that says so (`tokenIn`), as the last segment of the path.
 */
export function relayUrl(connection: RelayDial): URL {
  const url = new URL(connection.path, connection.relay);
  if (connection.token === undefined) return url;
  if (connection.tokenIn === 'path') url.pathname = `${url.pathname.replace(/\/+$/u, '')}/${connection.token}`;
  else url.searchParams.set('jwt', connection.token);
  return url;
}

/** Where to dial a MoQ connection, and the tokens it presents apart from the URL. */
export interface RelayDialing {
  url: URL;
  /** Presented at connect and, on a live session, in band whenever they change; empty where the URL carries the token. */
  tokens: string[];
}

/**
 * Where to dial, without what admits it: the token is presented beside the URL, at connect and then in band, so a
 * renewal on the same relay changes nothing but the tokens. A relay that reads its token from the URL's path (`tokenIn`,
 * the Cloudflare gateway) still gets it there, and a renewal there is a new URL.
 */
export function relayDial(connection: RelayDial): RelayDialing {
  if (connection.tokenIn === 'path' || connection.token === undefined) {
    return { url: relayUrl(connection), tokens: [] };
  }
  return { url: new URL(connection.path, connection.relay), tokens: [connection.token] };
}
