import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { portOf } from './port.ts';
import { artifact, isSource, localCrates } from '../src/cargo.ts';
import { serve } from '../src/server.ts';
import { servicesOf } from '../src/services.ts';
import { fill, withShellFile } from '../src/settings.ts';
import { Stack } from '../src/stack.ts';

test('an example file is filled in, its comments and other variables kept', () => {
  expect(fill('# A=1\nA=REPLACE\nB=2', new Map([['A', 'x=y']]))).toBe('# A=1\nA=x=y\nB=2');
});

test("a shell file's variables win, read as a shell reads them", () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'dev-settings-'));
  const file = path.join(directory, 'env');
  writeFileSync(file, 'ONE="a b"\nTWO=$ONE!\n');
  const env = withShellFile({ PATH: process.env.PATH, ONE: 'before' }, file);
  expect([env.ONE, env.TWO]).toEqual(['a b', 'a b!']);
  rmSync(directory, { recursive: true });
});

test("a service's crates are its dependencies in the repository, however deep", () => {
  const crate = (name: string, source: string | null) => ({
    id: name,
    name,
    manifest_path: `/r/${name}/Cargo.toml`,
    source
  });
  const metadata = {
    packages: [crate('app', null), crate('core', null), crate('serde', 'registry'), crate('unrelated', null)],
    resolve: {
      nodes: [
        { id: 'app', dependencies: ['serde'] },
        { id: 'serde', dependencies: ['core'] }
      ]
    },
    workspace_root: '/r'
  };
  expect(localCrates(metadata, 'app')).toEqual(['/r/app', '/r/core']);
});

test("Cargo's messages give the executable, and only sources start a build", () => {
  const line = JSON.stringify({ reason: 'compiler-artifact', executable: '/t/a', fresh: true, target: { name: 'a' } });
  expect(artifact(line, 'a')).toMatchObject({ executable: '/t/a', fresh: true });
  expect(artifact(line, 'b')).toBeNull();
  expect(artifact('Compiling', 'a')).toBeNull();
  expect(['src/a.rs', 'Cargo.toml', 'src/a.rs~', 'target/debug/x.json'].map(isSource)).toEqual([
    true,
    true,
    false,
    false
  ]);
});

test('each mode has everything its services need', () => {
  for (const mode of ['local', 'staging'] as const)
    new Stack(
      '/',
      {},
      servicesOf(mode, () => null)
    );
  const staging = servicesOf('staging', () => null).map(({ name }) => name);
  expect(staging).not.toContain('gatekeeper');
});

test('the page answers this machine only, and changes only as JSON', async () => {
  const server = await serve(new Stack('/', {}, []), 'test', 0);
  const port = portOf(server);
  const base = `http://127.0.0.1:${port}`;
  expect((await fetch(base)).status).toBe(200);
  expect((await fetch(`${base}/api/services/x/stop`, { method: 'POST' })).status).toBe(415);
  const headers = { 'content-type': 'application/json' };
  expect((await fetch(`${base}/api/services/x/stop`, { method: 'POST', headers })).status).toBe(404);
  const { request } = await import('node:http');
  const status = await new Promise(resolve =>
    request(`${base}/`, { headers: { host: 'example.com' } }, response => resolve(response.statusCode)).end()
  );
  expect(status).toBe(403);
  server.close();
});
