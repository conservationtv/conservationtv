import { execFileSync } from 'node:child_process';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { Hono } from 'hono';
import type { GenerateSpecOptions } from 'hono-openapi';
import { z } from 'zod';
import type { OperationRouter } from '../server/operation-router.js';

/** Response schemas, keyed by export name; the Zod ones with `meta({ id })` name their types in the document. */
export type ResponseSchemas = Readonly<Record<string, StandardSchemaV1>>;

/** The Worker source directory, and the app and schemas modules inside it (module specifiers relative to `dir`). */
export interface SourceConfig {
  dir?: string;
  app?: string;
  schemas?: string;
}

/** Where an API's contract files are. Paths are relative to its `contracts.config.ts`. */
export interface ContractFilesConfig {
  /** The published bundle. Default `./contracts/openapi.json`: a directory, so a Vite dev server never serves it as a file. */
  document?: string;
  /** The operation manifest the handshake reads, generated with the bundle. Default `./contracts/operations.json`. */
  manifest?: string;
  /** Frozen release bundles. Default `./contracts/snapshots`. */
  snapshots?: string;
  /**
   * Where the bundle and the snapshots were before they moved here, for as long as a base the checks compare with may
   * predate the move: a PR's base bundle is read from there when it isn't here, and each snapshot frozen there must be
   * here, unchanged.
   */
  movedFrom?: ContractPaths;
}

/** Locations of the document and its release history, both relative to the config file. */
export interface ContractPaths {
  document: string;
  snapshots: string;
}

/** An API on Hono: `generate` describes it from its routes and its handlers' types. */
export interface HonoContractsConfig extends ContractFilesConfig {
  /**
   * The complete Hono app, built with `router` so each operation's versions are known. Only its routes are read, so
   * an app with any env fits.
   */
  app: Pick<Hono, 'routes'>;
  router: OperationRouter;
  spec: Partial<GenerateSpecOptions>;
  schemas: ResponseSchemas;
  /** The Worker's TypeScript project, whose types describe the handlers' responses. Default `./tsconfig.json`. */
  tsconfig?: string;
  source?: SourceConfig;
}

/**
 * An API described elsewhere, such as the Rust agent's (in Rust): `generate` runs `generator`, from the config's
 * directory, which writes the bundle and the manifest at `document` and `manifest`. The rest reads what it wrote.
 */
export interface GeneratedContractsConfig extends ContractFilesConfig {
  generator: GeneratorCommand;
}

export interface GeneratorCommand {
  command: string;
  args?: readonly string[];
}

/** What an API's `contracts.config.ts` exports. */
export type ContractsConfig = HonoContractsConfig | GeneratedContractsConfig;

export function defineContracts<Config extends ContractsConfig>(config: Config): Config {
  return config;
}

export interface SourceLayout {
  /** Absolute, with a trailing slash. */
  dir: string;
  app: string;
  schemas: string;
}

/** `document` and `snapshots` as Git paths, relative to the repository root. */
export interface GitPaths {
  document: string;
  snapshots: string;
}

/** A Hono API, resolved: what its bundle is described from. */
export interface HonoOrigin {
  kind: 'hono';
  app: Pick<Hono, 'routes'>;
  router: OperationRouter;
  spec: Partial<GenerateSpecOptions>;
  schemas: ResponseSchemas;
  tsconfig: string;
  source: SourceLayout;
}

/** An API whose bundle a command writes. */
export interface GeneratedOrigin {
  kind: 'generated';
  command: string;
  args: readonly string[];
}

/** A config resolved to absolute paths, plus the repository the API lives in. */
export interface ContractsProject {
  /** Where the bundle comes from. */
  origin: HonoOrigin | GeneratedOrigin;
  dir: string;
  document: string;
  manifest: string;
  snapshots: string;
  /** The Git work tree root; snapshot immutability and PR comparisons read history relative to it. */
  root: string;
  paths: GitPaths;
  /** Where `paths` were before they moved, if they did (`movedFrom`). */
  moved?: GitPaths;
}

// The config module is the API's own code, so only its shape as a module is checked here; each field is used as typed.
const ModuleSchema = z.object({ default: z.custom<ContractsConfig>() });
type Module = z.output<typeof ModuleSchema>;

function isGenerated(config: ContractsConfig): config is GeneratedContractsConfig {
  return 'generator' in config;
}

/** Resolve only the configuration for the selected generator. Hono reads source files relative to the API directory. */
function resolveOrigin(dir: string, config: ContractsConfig): ContractsProject['origin'] {
  if (isGenerated(config)) {
    const { command, args = [] } = config.generator;
    return { kind: 'generated', command, args };
  }
  const { app, router, schemas, spec, source, tsconfig = 'tsconfig.json' } = config;
  return {
    kind: 'hono',
    app,
    router,
    spec,
    schemas,
    tsconfig: resolve(dir, tsconfig),
    source: {
      dir: `${resolve(dir, source?.dir ?? 'src')}/`,
      app: source?.app ?? './app',
      schemas: source?.schemas ?? './schemas'
    }
  };
}

/** Apply the defaults and make every path absolute. Git paths come from the work tree the config lives in. */
function resolveProject(configPath: string, config: ContractsConfig): ContractsProject {
  const dir = dirname(configPath);
  const at = (path: string) => resolve(dir, path);
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).trim();
  const document = at(config.document ?? 'contracts/openapi.json');
  const manifest = at(config.manifest ?? 'contracts/operations.json');
  const snapshots = at(config.snapshots ?? 'contracts/snapshots');
  const gitPaths = (document: string, snapshots: string): GitPaths => ({
    document: toGitPath(root, document),
    snapshots: `${toGitPath(root, snapshots)}/`
  });
  const moved = config.movedFrom && gitPaths(at(config.movedFrom.document), at(config.movedFrom.snapshots));
  return {
    origin: resolveOrigin(dir, config),
    dir,
    document,
    manifest,
    snapshots,
    root,
    paths: gitPaths(document, snapshots),
    ...(moved && { moved })
  };
}

export async function loadProject(configPath = resolve('contracts.config.ts')): Promise<ContractsProject> {
  const loaded: Module = ModuleSchema.parse(await import(pathToFileURL(configPath).href));
  return resolveProject(configPath, loaded.default);
}

function toGitPath(root: string, path: string): string {
  return relative(root, path).split('\\').join('/');
}

// Every API in the repository releases together, under one version: a release is tagged `vX.Y.Z`, and an API whose
// contract changed in it freezes the bundle as snapshots/vX.Y.Z.json.
const RELEASE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** `releaseName('v1.0.0')`: validate a release tag. */
export function releaseName(name: string | undefined): string {
  if (!name || !RELEASE.test(name)) throw new Error('Provide a release tag, for example v1.0.0');
  return name;
}

/** Compare release tags numerically, independently of file timestamps or lexical order. */
export function compareReleases(a: string, b: string): number {
  const left = releaseName(a).slice(1).split('.').map(BigInt);
  const right = releaseName(b).slice(1).split('.').map(BigInt);
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index]! < right[index]! ? -1 : 1;
  }
  return 0;
}

export function fileUrl(path: string): URL {
  return pathToFileURL(path);
}

export function filePath(url: URL): string {
  return fileURLToPath(url);
}
