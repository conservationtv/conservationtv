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
