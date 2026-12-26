import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The real apps, served: the studio's production build against a generated world (apps/studio/scenarios), and the two
// desktop windows from their dev servers. Each on a port of its own, away from the ones they develop on: from
// UI_FILMS_PORT up, so checkouts that record side by side each serve their own.

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

const PORT = Number(process.env.UI_FILMS_PORT ?? 6441);

export const APPS = {
  studio: {
    port: PORT,
    args: ['--filter', '@conservationtv/studio-scenarios', 'scenarios', 'serve', '--port', String(PORT)]
  },
  agent: {
    port: PORT + 1,
    args: [
      '--filter',
      '@conservationtv/agent-desktop',
      'exec',
      'vite',
      '--port',
      String(PORT + 1),
      '--host',
      '127.0.0.1'
    ]
  },
  simulator: {
    port: PORT + 2,
    args: [
      '--filter',
      '@conservationtv/simulator-desktop',
      'exec',
      'vite',
      '--port',
      String(PORT + 2),
      '--host',
      '127.0.0.1'
    ]
  }
};
export type App = keyof typeof APPS;

export const originOf = (app: App) => `http://127.0.0.1:${APPS[app].port}`;

async function up(app: App): Promise<boolean> {
  return fetch(originOf(app)).then(
    response => response.status < 500,
    () => false
  );
}

/** Serves the apps asked for, those not already up, and waits until each answers. */
export async function serve(apps: Set<App>): Promise<() => void> {
  const children: ChildProcess[] = [];
  const stop = () => {
    // Each leads a process group of its own, so pnpm's children go with it.
    for (const child of children) if (child.pid && child.exitCode === null) process.kill(-child.pid);
  };
  for (const app of apps) {
    if (await up(app)) continue;
    children.push(spawn('pnpm', APPS[app].args, { cwd: ROOT, stdio: 'ignore', detached: true }));
  }
  const deadline = Date.now() + 40_000;
  for (const app of apps) {
    while (!(await up(app))) {
      if (Date.now() > deadline) {
        stop();
        throw new Error(`${app} did not come up on ${originOf(app)}`);
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  return stop;
}
