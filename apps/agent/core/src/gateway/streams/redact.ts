// Keeping credentialed URLs out of logs. A URL the agent pushes to, or pulls from, carries what admits it: a token as
// `?jwt=`, a stream key in its path, query or after `#`, SRT's stream ID and passphrase, a password. MediaMTX has to be
// given them whole, and may name a destination as it connects to it, so each line it writes is filtered on its way to
// its log (converge's `redact`): every secret part of every URL it was given, and anything after such a URL's
// authority, is replaced.

/** What a secret is written as. */
const REDACTED = '[redacted]';

/** A relay URL to dial, and the token beside it: none where the URL carries it, in its path (`tokenIn: 'path'`). */
export interface DialedRelay {
  connect: string;
  token?: string;
}

/** The URLs among `dials` that are themselves credentials: those with no token beside them. */
export function credentialedUrls(dials: readonly DialedRelay[]): string[] {
  return dials.flatMap(dial => (dial.token === undefined ? [dial.connect] : []));
}

/**
 * A relay URL as it may be read back: its last path segment, the token of a relay that reads it from the path, hidden
 * where no token is beside it; still a URL.
 */
export function spokenConnect(dial: DialedRelay): string {
  if (dial.token !== undefined || !URL.canParse(dial.connect)) return dial.connect;
  const url = new URL(dial.connect);
  url.pathname = url.pathname.replace(/[^/]+\/*$/u, 'redacted');
  url.search = '';
  url.hash = '';
  return url.href;
}

/** Parts of a URL too short to be secrets are left alone: a port, `live`, an empty query value. */
const SHORTEST_SECRET = 6;

/** A URL's scheme and authority, as it is written: `rtmps://live.example.com:443`. */
function authorityOf(url: string): string | undefined {
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]+/iu.exec(url);
  return match?.[0];
}

/** Every part of the URL that may admit it: its query's values, its fragment, its password and user, its path's segments. */
function secretsOf(url: string): string[] {
  if (!URL.canParse(url)) return [url];
  const parsed = new URL(url);
  const parts = [
    ...parsed.searchParams.values(),
    parsed.hash.slice(1),
    decodeURIComponent(parsed.password),
    decodeURIComponent(parsed.username),
    ...parsed.pathname.split('/').map(segment => decodeURIComponent(segment))
  ];
  return parts.filter(part => part.length >= SHORTEST_SECRET);
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * The secrets of the URLs a process was given, as they are now, and each line it writes with them hidden: set again
 * whenever what it is given changes, without starting it again.
 */
export class Redactor {
  private secrets: string[] = [];
  private authorities: RegExp[] = [];

  /** The URLs, and any other secrets (a bearer token), the process is given now. */
  set(urls: readonly string[], secrets: readonly string[] = []): void {
    const all = new Set([...urls.flatMap(secretsOf), ...secrets.filter(secret => secret.length >= SHORTEST_SECRET)]);
    // Longest first, so a secret that contains another is hidden whole.
    this.secrets = [...all].sort((a, b) => b.length - a.length);
    const authorities = new Set(urls.map(authorityOf).filter(authority => authority !== undefined));
    this.authorities = [...authorities].map(authority => new RegExp(`${escaped(authority)}[^\\s"']*`, 'gu'));
  }

  /** The line, with every URL given cut at its authority, and every secret replaced. */
  redact = (line: string): string => {
    let redacted = line;
    for (const authority of this.authorities) {
      redacted = redacted.replace(authority, match => `${authorityOf(match) ?? ''}/${REDACTED}`);
    }
    for (const secret of this.secrets) redacted = redacted.replaceAll(secret, REDACTED);
    return redacted;
  };
}
