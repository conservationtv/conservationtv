// What the stack runs. `pnpm dev` has everything on this machine; `pnpm dev:staging` is the same but for the
// controlplane, which is staging's. Ports are fixed, and beside each other from 6420 (apps/studio/web/vite.config.ts).

import type { Definition } from './service.ts';

export type Mode = 'local' | 'staging';

const pnpm = (...args: string[]) => ['pnpm', ...args];

/** Migrations and seeds are only ever for the local databases, whatever the shell has set. */
const LOCAL_DATABASE = { DATABASE_URL: undefined };

const controlplane: readonly Definition[] = [
  {
    name: 'relays',
    title: 'Relays',
    about: "Gatekeeper's Postgres, and the MoQ and Iroh relays, in Docker",
    kind: 'task',
    command: pnpm('run', 'local:up'),
    cwd: 'apps/controlplane/gatekeeper'
  },
  {
    name: 'gatekeeper-db',
    title: 'Gatekeeper database',
    about: 'Migrated, and seeded with the local consumer',
    kind: 'task',
    command: ['sh', '-c', 'pnpm run db:migrate && pnpm run db:seed'],
    cwd: 'apps/controlplane/gatekeeper',
    env: LOCAL_DATABASE,
    after: ['relays']
  },
  {
    name: 'gatekeeper',
    title: 'Gatekeeper',
    about: 'Names the relays, and admits devices to them',
    kind: 'server',
    command: pnpm('run', 'dev'),
    cwd: 'apps/controlplane/gatekeeper',
    after: ['gatekeeper-db'],
    ready: 'http://localhost:6422/health'
  },
  {
    name: 'gatekeeper-admin',
    title: 'Gatekeeper admin',
    about: "The controlplane's admin UI",
    kind: 'server',
    command: pnpm('run', 'dev'),
    cwd: 'apps/controlplane/admin',
    after: ['gatekeeper'],
    ready: 'http://localhost:6424/admin/',
    link: 'http://localhost:6424/admin/'
  }
];

/** On Linux, containers can't reach what listens on loopback: see bridge.ts. */
const bridge: readonly Definition[] = [
  {
    name: 'relay-callbacks',
    title: 'Relay callbacks',
    about: 'Lets the relays, in Docker, reach gatekeeper on this machine',
    kind: 'server',
    command: ['node', 'src/bridge.ts', '6422'],
    cwd: 'tools/dev',
    after: ['gatekeeper'],
    readyLine: 'Passing'
  }
];

const optional: readonly Definition[] = [
  {
    name: 'simulator',
    title: 'Camera simulator',
    about: 'Its window, with made-up cameras: `pnpm --filter @conservationtv/simulator-desktop dev` hosts real ones',
    kind: 'server',
    command: pnpm('exec', 'vite'),
    cwd: 'apps/simulator/desktop',
    ready: 'http://localhost:6431/',
    link: 'http://localhost:6431/',
    optional: true
  },
  {
    name: 'review',
    title: 'Review tool',
    about: 'Pull requests, laid out for reading',
    kind: 'server',
    command: pnpm('run', 'dev'),
    cwd: 'tools/review',
    ready: 'http://localhost:6423/',
    link: 'http://localhost:6423/',
    optional: true
  },
  {
    name: 'email',
    title: 'Emails',
    about: 'Previews of the emails the studio sends',
    kind: 'server',
    command: pnpm('run', 'dev'),
    cwd: 'packages/email',
    ready: 'http://localhost:3030/',
    link: 'http://localhost:3030/',
    optional: true
  }
];

const studio = (mode: Mode): readonly Definition[] => [
  {
    name: 'studio-postgres',
    title: 'Studio Postgres',
    about: 'Postgres and PgBouncer, in Docker',
    kind: 'task',
    command: pnpm('run', 'db:up'),
    cwd: 'apps/studio/api'
  },
  {
    name: 'studio-db',
    title: 'Studio database',
    about: 'Migrated',
    kind: 'task',
    command: pnpm('run', 'db:migrate'),
    cwd: 'apps/studio/api',
    env: LOCAL_DATABASE,
    after: ['studio-postgres']
  },
  {
    name: 'studio-api',
    title: 'Studio API',
    about: mode === 'local' ? 'Against the local gatekeeper' : "Against staging's gatekeeper",
    kind: 'server',
    command: pnpm('run', mode === 'local' ? 'dev' : 'dev:staging'),
    cwd: 'apps/studio/api',
    // The API won't start without one. Connecting a Twitch channel needs a real one, and its secret.
    defaults: { TWITCH_CLIENT_ID: 'unset' },
    after: mode === 'local' ? ['studio-db', 'gatekeeper'] : ['studio-db'],
    ready: 'http://localhost:6421/health'
  },
  {
    name: 'studio-web',
    title: 'Studio',
    about: 'The studio web app',
    kind: 'server',
    command: pnpm('run', 'dev'),
    cwd: 'apps/studio/web',
    ready: 'http://localhost:6420/',
    link: 'http://localhost:6420/'
  },
  {
    name: 'agent',
    title: 'Agent',
    about: 'The Rust agent, rebuilt and restarted as its crates change',
    kind: 'server',
    crate: 'ctv-agent-dev',
    command: ['--env-file', '.env'],
    cwd: 'apps/agent/runner',
    env: { AGENT_MODE: 'conservationtv', STUDIO_API_URL: 'http://localhost:6421' },
    after: ['studio-api'],
    ready: 'http://127.0.0.1:6429/api/view'
  },
  {
    name: 'agent-ui',
    title: 'Agent UI',
    about: "The desktop app's window, in the browser",
    kind: 'server',
    command: pnpm('exec', 'vite'),
    cwd: 'apps/agent/desktop',
    ready: 'http://localhost:6430/',
    link: 'http://localhost:6430/'
  }
];

/** The servers with a page first, then the others, then the tasks before them: the order they are looked for in. */
const place = ({ kind, link, optional: extra }: Definition) =>
  extra === true ? 3 : kind === 'task' ? 2 : link === undefined ? 1 : 0;

/** What `mode` runs, in the order the page lists it. */
export function servicesOf(mode: Mode): readonly Definition[] {
  const local = mode === 'local' ? controlplane : [];
  const callbacks = mode === 'local' && process.platform === 'linux' ? bridge : [];
  return [...studio(mode), ...local, ...callbacks, ...optional].toSorted((a, b) => place(a) - place(b));
}
