import { z } from 'zod';

export const SCHEME = 'ctvagent';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const SetupSchema = z.object({
  api: z.url({ protocol: /^https?$/ }).refine(api => {
    const url = new URL(api);
    return url.protocol === 'https:' || LOOPBACK.has(url.hostname);
  }, 'The studio must be reached over HTTPS, unless it runs on this computer'),
  id: z.string().min(1),
  name: z.string().min(1),
  key: z.string().refine(key => Buffer.from(key, 'base64url').length === 32, 'The key must be 32 bytes of base64url')
});
type Setup = z.output<typeof SetupSchema>;

export interface SetupLink {
  apiUrl: string;
  id: string;
  name: string;
  secretKey: Uint8Array;
}

/** Whether a command-line argument is one of this app's links: Windows and Linux pass a link on the command line. */
export function isLink(argument: string): boolean {
  return argument.startsWith(`${SCHEME}:`);
}

/** The setup link `text` is, or an error saying why it is not one. */
export function parseLink(text: string): SetupLink | Error {
  const url = URL.parse(text);
  if (url === null) return new Error('The link is not a URL');
  if (url.protocol !== `${SCHEME}:`) return new Error(`The link is not a ${SCHEME}:// link`);
  if (url.hostname !== 'setup') return new Error(`This app does not know what to do with ${SCHEME}://${url.hostname}`);
  const parsed = SetupSchema.safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) return new Error(`The link is missing something: ${z.prettifyError(parsed.error)}`);
  const { api, id, name, key }: Setup = parsed.data;
  return { apiUrl: api, id, name, secretKey: new Uint8Array(Buffer.from(key, 'base64url')) };
}
