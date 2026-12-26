// What the services read from files that aren't in the repository: made on the first run where they can be, and never
// changed once there.

import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const random = () => randomBytes(32).toString('base64');

/** An ES256 signing key set, as gatekeeper's .dev.vars.example describes. */
function signingKeys(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { kty, crv, x, y, d } = privateKey.export({ format: 'jwk' });
  return JSON.stringify({ active_kid: 'local-1', keys: [{ kty, crv, x, y, d, alg: 'ES256', kid: 'local-1' }] });
}

/** `text`, with each variable `values` names set to its value. */
export function fill(text: string, values: ReadonlyMap<string, string>): string {
  return text
    .split('\n')
    .map(line => {
      const value = values.get(line.slice(0, line.indexOf('=')));
      return value === undefined ? line : `${line.slice(0, line.indexOf('='))}=${value}`;
    })
    .join('\n');
}

/** Makes `directory`'s .dev.vars from its example, with secrets of its own, if it has none: whether it did. */
function makeDevVars(directory: string, values: ReadonlyMap<string, string>): boolean {
  const file = path.join(directory, '.dev.vars');
  if (existsSync(file)) return false;
  const text = fill(readFileSync(path.join(directory, '.dev.vars.example'), 'utf8'), values);
  // `wx`: never over one made meanwhile.
  writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  return true;
}

/** Makes the Workers' secrets that are missing, returning the files made. */
export function makeSecrets(root: string): string[] {
  const secrets = new Map([
    [
      'apps/studio/api',
      new Map([
        ['BETTER_AUTH_SECRET', random()],
        ['FIELD_KEY', random()]
      ])
    ],
    ['apps/controlplane/gatekeeper', new Map([['MOQ_SIGNING_KEYS', `'${signingKeys()}'`]])]
  ]);
  return [...secrets]
    .filter(([directory, values]) => makeDevVars(path.join(root, directory), values))
    .map(([directory]) => `${directory}/.dev.vars`);
}

/** The environment, with what the shell file `file` sets over it: read by a shell, as it may use one's syntax. */
export function withShellFile(env: NodeJS.ProcessEnv, file: string): NodeJS.ProcessEnv {
  if (!existsSync(file)) return env;
  const read = spawnSync('sh', ['-c', 'set -a; . "$1"; env -0', 'sh', file], { env, encoding: 'utf8' });
  if (read.status !== 0) throw new Error(`${file} can't be read: ${read.stderr.trim()}`);
  const pairs = read.stdout.split('\0').filter(pair => pair.includes('='));
  return Object.fromEntries(pairs.map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
}
