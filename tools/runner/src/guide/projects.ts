import { z } from 'zod';
import type { GuidePage, StageKind } from '../guide.ts';
import type { ChangedFile, Checkout } from './checkout.ts';

// The workspace's projects (each directory with a package.json), how each is laid out for reading, and which stage of
// its page a file belongs to. A layout is a list of stages in reading order; a file goes to the first stage, in order
// of how specific its rule is, whose rule its path matches. The rules are this repository's conventions written down:
// where routes, services, schemas and runtimes are kept.

const ManifestSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  exports: z.union([z.string(), z.record(z.string(), z.json())]).optional(),
  main: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional()
});
export type Manifest = z.output<typeof ManifestSchema>;

/** A package.json's text as a manifest; an unreadable one is an empty manifest. */
export function manifestOf(text: string | null): Manifest {
  if (text === null) return {};
  try {
    return ManifestSchema.parse(JSON.parse(text));
  } catch {
    return {};
  }
}

export const dependencyGroups = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies'
] as const;

export interface Project {
  /** Its page's id. */
  id: string;
  name: string;
  /** Its directory, without a trailing slash; empty for the repository itself. */
  dir: string;
  manifest: Manifest;
  layout: GuidePage['layout'];
  /** For a project generated from an API's document (its SDK, its CLI): that API's directory. */
  generatedFrom: string | null;
  /** The directories, relative to the project, that hold a `runtime.ts`: each is one long-running part. */
  runtimes: readonly string[];
}

export function pageId(dir: string): string {
  return dir ? dir.replace(/[^a-z0-9]+/gi, '-').toLowerCase() : 'repository';
}

/** What is in no project: docs, the workspace's own configuration, the lockfile, CI. */
export const repository: Project = {
  id: pageId(''),
  name: 'Repository',
  dir: '',
  manifest: {},
  layout: 'repository',
  generatedFrom: null,
  runtimes: []
};

/** How a project is laid out, from what it holds: an API has a contract, a web app a route table. */
function layoutOf(dir: string, files: ReadonlySet<string>, manifest: Manifest): Project['layout'] {
  if (files.has(`${dir}/contracts/openapi.json`)) return 'api';
  const routed = files.has(`${dir}/src/routes.ts`) || files.has(`${dir}/app/routes.ts`);
  if (routed && manifest.dependencies?.['react-router']) return 'web';
  return 'library';
}

/** The API a project's generated code is generated from: the project beside it that has a contract. */
function apiBeside(dir: string, files: ReadonlySet<string>, dirs: readonly string[]): string | null {
  const generated = [...files].some(file => file.startsWith(`${dir}/src/generated/`));
  if (!generated) return null;
  const parent = dir.slice(0, dir.lastIndexOf('/'));
  const beside = dirs.filter(other => other !== dir && other.startsWith(`${parent}/`));
  return beside.find(other => files.has(`${other}/contracts/openapi.json`)) ?? null;
}

/** Every project of the workspace, as the head has them. */
export function projectsOf(checkout: Checkout): Project[] {
  const files = new Set(checkout.files);
  const dirs = checkout.files
    .filter(file => file.endsWith('/package.json'))
    .map(file => file.slice(0, -'/package.json'.length));
  return dirs.map(dir => {
    const manifest = manifestOf(checkout.head(`${dir}/package.json`));
    const runtimes = checkout.files
      .filter(file => file.startsWith(`${dir}/`) && file.endsWith('/runtime.ts'))
      .map(file => file.slice(dir.length + 1, -'/runtime.ts'.length));
    return {
      id: pageId(dir),
      name: manifest.name ?? dir,
      dir,
      manifest,
      layout: layoutOf(dir, files, manifest),
      generatedFrom: apiBeside(dir, files, dirs),
      runtimes
    };
  });
}

/** The project a file is in: the one whose directory is the longest that holds it; the repository's otherwise. */
export function projectOf(projects: readonly Project[], file: string): Project {
  const holding = projects.filter(project => file.startsWith(`${project.dir}/`));
  return holding.toSorted((a, b) => b.dir.length - a.dir.length)[0] ?? repository;
}

/** A stage of a layout: what it is called on the page, and what to read it for. */
export interface StageDefinition {
  id: string;
  kind: StageKind;
  title: string;
  blurb: string;
}

const packages: StageDefinition = {
  id: 'packages',
  kind: 'packages',
  title: 'Packages & environment',
  blurb:
    'What the project installs, runs and reads from its environment. A new dependency is code nobody here reviewed; a new binding or secret has to exist wherever this is deployed.'
};
const tests: StageDefinition = {
  id: 'tests',
  kind: 'code',
  title: 'Tests',
  blurb: 'What the change is checked by.'
};
const docs: StageDefinition = {
  id: 'docs',
  kind: 'code',
  title: 'Docs',
  blurb: 'What the project says of itself.'
};
const other: StageDefinition = {
  id: 'other',
  kind: 'code',
  title: 'Everything else',
  blurb: 'Changed files no other stage has.'
};

const layouts = {
  api: [
    packages,
    {
      id: 'operations',
      kind: 'operations',
      title: 'Operations',
      blurb:
        'What clients can ask of this API, as they would ask it. A version that has been released is frozen: changing or retiring one breaks the clients that already call it.'
    },
    {
      id: 'routes',
      kind: 'routes',
      title: 'Routes & middleware',
      blurb: 'Where each operation is served: what a request passes through, then what its handler calls.'
    },
    {
      id: 'configuration',
      kind: 'code',
      title: 'Configuration',
      blurb: 'How what the project is told to run becomes what each of its runtimes runs.'
    },
    {
      id: 'runtimes',
      kind: 'code',
      title: 'Runtimes',
      blurb: 'The long-running parts, each with the files kept beside it.'
    },
    {
      id: 'services',
      kind: 'code',
      title: 'Services & helpers',
      blurb: 'What the routes call, nearest the routes first.'
    },
    {
      id: 'database',
      kind: 'database',
      title: 'Database',
      blurb:
        'What each migration does to the tables and to the rows in them, in the order they run; then the schema they were generated from.'
    },
    tests,
    docs,
    other
  ],
  web: [
    packages,
    {
      id: 'screens',
      kind: 'screens',
      title: 'Routes & screens',
      blurb: 'Each URL the app answers and the module that draws it, with the operations it asks the API for.'
    },
    {
      id: 'components',
      kind: 'code',
      title: 'Components',
      blurb: 'What the screens are built from, nearest the screens first.'
    },
    {
      id: 'hooks',
      kind: 'code',
      title: 'Hooks, queries & forms',
      blurb: 'Where the app reads and changes data: each query and mutation with the operation it calls.'
    },
    {
      id: 'services',
      kind: 'code',
      title: 'Libraries & helpers',
      blurb: 'What the rest of the app leans on.'
    },
    tests,
    docs,
    other
  ],
  library: [
    packages,
    {
      id: 'exports',
      kind: 'exports',
      title: 'Public API',
      blurb: 'What other packages can import from this one, and where the workspace uses it.'
    },
    {
      id: 'services',
      kind: 'code',
      title: 'Implementation',
      blurb: 'What is behind the public API.'
    },
    tests,
    docs,
    other
  ],
  repository: [
    {
      ...packages,
      title: 'Workspace',
      blurb: 'What every project shares: the catalog of versions, the lockfile, and the workspace’s own scripts.'
    },
    {
      id: 'services',
      kind: 'code',
      title: 'Tooling & CI',
      blurb: 'What builds, checks and ships the workspace.'
    },
    docs,
    other
  ]
} satisfies Record<Project['layout'], StageDefinition[]>;

/** A layout's stages, in reading order. */
export function stagesOf(project: Project): readonly StageDefinition[] {
  return layouts[project.layout];
}

/** A path rule: the stage a file goes to when its path, relative to its project, matches. */
interface Rule {
  stage: string;
  pattern: RegExp;
}

/** What configures a project rather than being its code, wherever the project is. */
const configuration =
  /^(?:package\.json|tsconfig[^/]*\.json|[^/]+\.config\.[cm]?[jt]s|\.dev\.vars\.example|\.env[^/]*|\.gitignore|\.npmrc|Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|docker\/.+|src-tauri\/(?:tauri\.conf\.json|capabilities\/.+)|src\/env\/.+|worker-configuration\.d\.ts)$/;

const shared: Rule[] = [
  { stage: 'tests', pattern: /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/ },
  { stage: 'docs', pattern: /\.mdx?$/ },
  { stage: 'packages', pattern: configuration }
];

const rules = {
  api: [
    ...shared,
    { stage: 'operations', pattern: /^contracts\// },
    { stage: 'database', pattern: /^(?:drizzle\/|src\/db\/)/ },
    {
      stage: 'routes',
      pattern: /^src\/(?:routes\/|middleware\/|api\/|app\.ts$|index\.ts$|openapi\.ts$|schemas\.ts$)/
    },
    { stage: 'configuration', pattern: /(?:^|\/)configuration(?:\.ts$|\/)/ },
    { stage: 'services', pattern: /^src\// }
  ],
  web: [
    ...shared,
    { stage: 'screens', pattern: /^src\/(?:routes\.ts$|routes\/|root\.tsx$)/ },
    { stage: 'components', pattern: /^src\/components\// },
    { stage: 'hooks', pattern: /^src\/(?:hooks|queries|stores|forms)\// },
    { stage: 'services', pattern: /^(?:src|worker)\// }
  ],
  library: [...shared, { stage: 'services', pattern: /^(?:src|scripts|bin)\// }],
  repository: [
    { stage: 'docs', pattern: /\.mdx?$/ },
    { stage: 'packages', pattern: /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.pnpmfile\.cjs|\.npmrc)$/ },
    { stage: 'services', pattern: /^(?:\.github\/|tools\/|[^/]+\.config\.[cm]?[jt]s$|\.[^/]+rc(?:\.json)?$)/ }
  ]
} satisfies Record<Project['layout'], Rule[]>;

/** Whether a file is one of a runtime's: in a directory that holds a `runtime.ts`, or under one. */
export function runtimeOf(project: Project, relative: string): string | null {
  const holding = project.runtimes.filter(dir => relative.startsWith(`${dir}/`));
  return holding.toSorted((a, b) => b.length - a.length)[0] ?? null;
}

/** The stage of its project's page a changed file is read in. */
export function stageOf(project: Project, file: ChangedFile): string {
  const relative = project.dir ? file.path.slice(project.dir.length + 1) : file.path;
  const matched = rules[project.layout].find(rule => rule.pattern.test(relative))?.stage ?? 'other';
  // Only a project with runtimes has configuration to turn into what they run; elsewhere it is a service like any other.
  const stage = matched === 'configuration' && !project.runtimes.length ? 'services' : matched;
  // A runtime's files are read together, whatever they would otherwise be.
  if (stage === 'services' && runtimeOf(project, relative) !== null) return 'runtimes';
  return stage;
}

/** The directory a file is read with: relative to its project, without the `src` every project keeps its code in. */
export function groupOf(project: Project, file: string): string {
  const relative = project.dir ? file.slice(project.dir.length + 1) : file;
  const runtime = runtimeOf(project, relative);
  const dir = runtime ?? relative.slice(0, Math.max(relative.lastIndexOf('/'), 0));
  return dir.replace(/^src(?:\/|$)/, '');
}

/** The names of the workspace's projects a manifest depends on, in any group. */
export function workspaceDependencies(manifest: Manifest, names: ReadonlySet<string>): string[] {
  const all = dependencyGroups.flatMap(group => Object.keys(manifest[group] ?? {}));
  return [...new Set(all)].filter(name => names.has(name));
}
