import { describe, expect, it } from 'vitest';
import { credentialedUrls, Redactor, spokenConnect } from '../src/gateway/streams/redact.ts';

// A relay that reads its token from the URL's path (`tokenIn: 'path'`, Cloudflare's, whose publish token covers the
// whole relay for up to a year) has no token beside its URL: the URL is the credential, and is kept out of logs and
// read back hidden.

const TOKEN = 'eyJhbGciOiJFUzI1NiJ9.cloudflare-path-token';
const PATH_TOKEN = { connect: `https://relay.cloudflare.example/test/org/d1/${TOKEN}` };
const BESIDE = { connect: 'https://ldn.example/test/org/d1', token: 'eyJhbGciOiJFUzI1NiJ9.beside' };

describe('a relay URL with its token in its path', () => {
  it('is a credential to keep out of logs, where one with a token beside it is not', () => {
    expect(credentialedUrls([PATH_TOKEN, BESIDE])).toEqual([PATH_TOKEN.connect]);
  });

  it('is hidden from what a process logs of it', () => {
    const redactor = new Redactor();
    redactor.set(credentialedUrls([PATH_TOKEN]));
    const line = redactor.redact(`connecting url=${PATH_TOKEN.connect} broadcast=live.hang`);
    expect(line).not.toContain(TOKEN);
    expect(line).toContain('https://relay.cloudflare.example/[redacted]');
  });

  it('is read back with its token hidden, still a URL; one with a token beside it as it is', () => {
    const spoken = spokenConnect(PATH_TOKEN);
    expect(spoken).toBe('https://relay.cloudflare.example/test/org/d1/redacted');
    expect(URL.canParse(spoken)).toBe(true);
    expect(spokenConnect(BESIDE)).toBe(BESIDE.connect);
  });
});
