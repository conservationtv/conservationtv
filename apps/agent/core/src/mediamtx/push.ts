import { mediamtxUrlOf, type UrlProtocol } from '@conservationtv/protocols';

// Where MediaMTX pushes a path by its `forward`, from a connection by URL the studio API gave: one table for every
// protocol, as the protocol vocabulary names it for MediaMTX (`@conservationtv/protocols`). A WebRTC WHIP endpoint is
// `whips:` (`whip:` without TLS), its token presented as its bearer token; every other URL is pushed to as it is,
// carrying the token as `?jwt=`, or a credential of its own in it (a stream key, SRT's stream ID and passphrase).

/** A `forward` destination, as MediaMTX takes it. */
export interface PushDestination {
  dest: string;
  whipBearerToken?: string;
}

/** Where to push by the protocol to `url`, presenting `token`. Never logged: it carries what admits it. */
export function pushDestination(protocol: UrlProtocol, url: string, token: string | undefined): PushDestination {
  if (protocol === 'webrtc') {
    const dest = mediamtxUrlOf(protocol, url, 'destination');
    return token === undefined ? { dest } : { dest, whipBearerToken: token };
  }
  const withToken = new URL(url);
  if (token !== undefined) withToken.searchParams.set('jwt', token);
  return { dest: mediamtxUrlOf(protocol, withToken.href, 'destination') };
}
