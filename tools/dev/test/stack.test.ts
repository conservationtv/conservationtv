import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { portOf } from './port.ts';
import type { Definition, Status } from '../src/service.ts';
import { Stack } from '../src/stack.ts';

let root = '';
let stack: Stack | null = null;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'dev-stack-'));
});

afterEach(async () => {
  await stack?.stopAll();
  stack = null;
  rmSync(root, { recursive: true, force: true });
});

const node = (script: string) => [process.execPath, '-e', script];

const define = (name: string, command: readonly string[], more: Partial<Definition> = {}): Definition => ({
  name,
  title: name,
  about: '',
  kind: 'server',
  command,
  cwd: '.',
  readyLine: 'up',
  ...more
});

const SERVER = node("console.log('up'); setInterval(() => {}, 1000)");

function start(definitions: readonly Definition[], named: readonly string[] = []) {
  // A target directory of its own: one named in the environment could be locked by another build.
  const made = new Stack(root, { ...process.env, CARGO_TARGET_DIR: path.join(root, 'target') }, definitions);
  stack = made;
  const order: string[] = [];
  made.follow(happened => {
    if (happened.type === 'service') order.push(`${happened.service.name} ${happened.service.status}`);
  });
  made.startAll(named);
  const reaches = (name: string, status: Status) =>
    vi.waitFor(() => expect(made.views.find(view => view.name === name)?.status).toBe(status), { timeout: 5000 });
  const detail = (name: string) => made.views.find(view => view.name === name)?.detail;
  return { stack: made, order, reaches, detail };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a service starts once what it needs is ready, and stops before it', async () => {
  const {
    stack: made,
    order,
    reaches
  } = start([
    define('api', SERVER, { after: ['db'] }),
    define('db', node('setTimeout(() => {}, 200)'), { kind: 'task' })
  ]);
  await reaches('api', 'ready');
  expect(order.indexOf('db done')).toBeLessThan(order.indexOf('api starting'));
  await made.stopAll();
  expect(order.indexOf('api off')).toBeLessThan(order.indexOf('db off'));
});

test('one that fails says why, and what needs it goes on once it is run again', async () => {
  const flag = path.join(root, 'flag');
  const {
    stack: made,
    reaches,
    detail
  } = start([
    define('db', node(`process.exit(require('fs').existsSync(${JSON.stringify(flag)}) ? 0 : 3)`), { kind: 'task' }),
    define('api', SERVER, { after: ['db'] })
  ]);
  await reaches('db', 'failed');
  expect(detail('db')).toBe('It ended with code 3');
  await reaches('api', 'waiting');
  writeFileSync(flag, '');
  await made.restart('db');
  await reaches('api', 'ready');
});

test('stopping reaches what a service started, and a task still running', async () => {
  const child = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);";
  const { stack: made, reaches } = start([
    define('server', node(`${child} console.log('pid ' + c.pid); console.log('up'); setInterval(() => {}, 1000)`)),
    define('task', node('setInterval(() => {}, 1000)'), { kind: 'task' })
  ]);
  await reaches('server', 'ready');
  await reaches('task', 'starting');
  const pid = Number(made.logOf('server')[0].replace('pid ', ''));
  expect(alive(pid)).toBe(true);
  await made.stopAll();
  await vi.waitFor(() => expect(alive(pid)).toBe(false));
  await reaches('task', 'off');
});

test('a server that ends by itself has failed, and starts again when asked', async () => {
  const { stack: made, reaches } = start([
    define('server', node("console.log('up'); setTimeout(() => process.exit(1), 300)"))
  ]);
  await reaches('server', 'ready');
  await reaches('server', 'failed');
  await made.restart('server');
  await reaches('server', 'ready');
});

test('a port someone else has is said, not taken for the service', async () => {
  const other = createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => other.once('listening', resolve));
  const port = portOf(other);
  const { reaches, detail } = start([define('web', SERVER, { ready: `http://localhost:${port}/` })]);
  await reaches('web', 'failed');
  expect(detail('web')).toContain('already in use');
  other.close();
});

test('an optional service starts only when named, and one missing something says what', async () => {
  const { reaches, detail } = start(
    [
      define('extra', SERVER, { optional: true }),
      define('other', SERVER, { optional: true }),
      define('agent', SERVER, { missing: () => 'no key' })
    ],
    ['extra']
  );
  await reaches('extra', 'ready');
  await reaches('other', 'off');
  await reaches('agent', 'failed');
  expect(detail('agent')).toBe('no key');
});

const MAIN = (says: string) =>
  `fn main() { println!("up ${says}"); loop { std::thread::sleep(std::time::Duration::from_secs(1)); } }`;

test('a Rust service is replaced by a good build only', { timeout: 60_000 }, async () => {
  const main = path.join(root, 'main.rs');
  writeFileSync(
    path.join(root, 'Cargo.toml'),
    '[package]\nname = "it"\nversion = "0.0.0"\nedition = "2024"\n[[bin]]\nname = "it"\npath = "main.rs"\n'
  );
  writeFileSync(path.join(root, 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "it"\nversion = "0.0.0"\n');
  writeFileSync(main, MAIN('one'));
  const { stack: made, reaches, detail } = start([define('it', [], { crate: 'it' })]);
  const says = (line: string) =>
    vi.waitFor(() => expect(made.logOf('it')).toContain(line), { timeout: 20_000, interval: 50 });
  await says('up one');
  await reaches('it', 'ready');

  writeFileSync(main, 'fn main() { nonsense }');
  await vi.waitFor(() => expect(detail('it')).toContain('last good one still runs'), { timeout: 20_000 });
  await reaches('it', 'ready');

  writeFileSync(main, MAIN('two'));
  await says('up two');
  await reaches('it', 'ready');
  await sleep(300);
  expect(made.logOf('it').filter(line => line.startsWith('up'))).toEqual(['up one', 'up two']);
});
