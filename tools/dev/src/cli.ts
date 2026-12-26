// `pnpm dev`: starts the studio, its API, the controlplane and the agent, with everything each needs, and a page to
// follow them on. `pnpm dev:staging` uses staging's controlplane instead of a local one.
//
//   pnpm dev                    everything but the optional services
//   pnpm dev --with review      one of those too (repeat it for more)
//   pnpm dev --logs             every service's log in the terminal, as well as on the page
//   pnpm dev --no-open          without opening the page
//
// Ctrl-C stops everything it started but the databases and relays, which Docker keeps; a second Ctrl-C doesn't wait.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { serve } from './server.ts';
import type { Status, View } from './service.ts';
import { servicesOf, type Mode } from './services.ts';
import { makeSecrets, withShellFile } from './settings.ts';
import { Stack } from './stack.ts';

const ROOT = path.resolve(import.meta.dirname, '../../..');
/** Beside the servers it runs (6420 to 6424). */
const PORT = 6425;
const URL_OF_PAGE = `http://localhost:${PORT}/`;
/** The lines of a failed service's log to show in the terminal. */
const FAILED_LINES = 15;

const { values } = parseArgs({
  options: {
    staging: { type: 'boolean', default: false },
    with: { type: 'string', multiple: true, default: [] },
    logs: { type: 'boolean', default: false },
    open: { type: 'boolean', default: true }
  },
  allowNegative: true
});

const mode: Mode = values.staging ? 'staging' : 'local';

function agentMissing(): string | null {
  return existsSync(path.join(ROOT, 'apps/agent/runner/.env'))
    ? null
    : 'apps/agent/runner/.env is missing: it needs AGENT_NAME and AGENT_SECRET_KEY, from an agent made in the studio';
}

/** Opens the page in the browser, where there is one. */
function open() {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(opener, [URL_OF_PAGE], { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref();
}

const MARKS = {
  off: '○',
  waiting: '…',
  building: '…',
  starting: '…',
  ready: '●',
  done: '✓',
  failed: '✗'
} satisfies Record<Status, string>;

/** Says each change of status once, with the end of the log of one that failed. */
function report(stack: Stack) {
  const said = new Map<string, string>();
  // Waiting and off aren't said: every service is one at the start, and the other at the end. A failure is said with why, and a page with where.
  const sayService = ({ name, status, detail, link }: View) => {
    const more = detail ?? (status === 'ready' ? link : null);
    if (said.get(name) === `${status} ${more}` || status === 'waiting' || status === 'off') return;
    said.set(name, `${status} ${more}`);
    console.log(`${MARKS[status]} ${name.padEnd(17)} ${status}${more === null ? '' : `  ${more}`}`);
    if (status === 'failed' && !values.logs) {
      for (const line of stack.logOf(name).slice(-FAILED_LINES)) console.log(`    ${line}`);
    }
  };
  stack.follow(happened => {
    if (happened.type === 'service') sayService(happened.service);
    else if (values.logs) console.log(`${happened.name.padEnd(17)} | ${happened.line}`);
  });
}

if (mode === 'local' || !existsSync(path.join(ROOT, 'apps/studio/api/.dev.vars'))) {
  for (const file of makeSecrets(ROOT)) console.log(`Made ${file}, with new local secrets`);
}
const env = mode === 'staging' ? withShellFile(process.env, path.join(ROOT, '.env.staging.local')) : process.env;
const stack = new Stack(ROOT, env, servicesOf(mode, agentMissing));
for (const name of values.with) {
  if (!stack.has(name))
    throw new Error(
      `--with ${name}: there is no such service. There are: ${stack.views.map(view => view.name).join(', ')}`
    );
}

await serve(stack, mode === 'local' ? 'pnpm dev' : 'pnpm dev:staging', PORT).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE') throw error;
  console.error(`The stack is already running: ${URL_OF_PAGE}`);
  process.exit(1);
});
console.log(`\n  ${URL_OF_PAGE}\n`);
report(stack);
stack.startAll(values.with);
if (values.open) open();

let stopping = false;
const quit = () => {
  if (stopping) process.exit(1);
  stopping = true;
  console.log('\nStopping (again to stop at once)');
  void stack.stopAll().then(() => process.exit(0));
};
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
process.on('SIGHUP', quit);
