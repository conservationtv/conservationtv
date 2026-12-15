// Holds the repository to the one MoQ generation packages/moq-generation names: `pnpm check:moq-generation`, run by CI
// before anything deploys (.github/workflows/controlplane.yml, studio-release.yml) and by the lint signoff. It fails
// when
//   - a `@moq/*` entry in pnpm-workspace.yaml's catalog is not of MOQ_GENERATION (bar the packages upstream versions
//     apart), or a workspace package names a `@moq/*` version of its own instead of the catalog's;
//   - MOQ_RELAY_VERSION or MOQ_CLI_VERSION is not of MOQ_GENERATION;
//   - a tracked file names a moq-relay image (`moq-relay:<version>`) other than MOQ_RELAY_VERSION, or pins it by a
//     digest other than MOQ_RELAY_IMAGE's;
//   - pnpm-lock.yaml resolves more than one version of @moq/net, which @moq/watch, @moq/publish and @moq/json share.
// Run from anywhere: it reads the repository the script is in. `--root <dir>` reads another checkout instead.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  MOQ_CLI_VERSION,
  MOQ_GENERATION,
  MOQ_RELAY_IMAGE,
  MOQ_RELAY_VERSION
} from '../packages/moq-generation/src/index.ts';

/** `@moq/*` packages upstream releases on numbers of their own, outside the generation. */
const VERSIONED_APART = new Set(['@moq/qmux', '@moq/web-transport']);

/** The package every MoQ library shares objects of: one copy of it, or two that disagree about whose `Track` is whose. */
const SHARED = '@moq/net';

/** A moq-relay image reference: its version tag, and the digest it is pinned by, if any. */
const RELAY_IMAGE = /moq-relay:(\d+\.\d+\.\d+[\w.-]*)(?:@(sha256:[0-9a-f]{64}))?/g;

/** A `@moq/*` dependency in a package.json, in any of its dependency fields. */
const MANIFEST_DEPENDENCY = /"(@moq\/[\w.-]+)"\s*:\s*"([^"]*)"/g;

/** A `@moq/*` entry indented beneath the workspace catalog. */
const CATALOG_ENTRY = /^\s+['"]?(@moq\/[\w.-]+)['"]?:\s*['"]?([^'"\s#]+)/;

const { values } = parseArgs({ options: { root: { type: 'string' } } });
const root = path.resolve(values.root ?? path.join(import.meta.dirname, '..'));
const PINNED_DIGEST = MOQ_RELAY_IMAGE.split('@')[1];

const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const ofGeneration = (version: string) => version.startsWith(`${MOQ_GENERATION}.`);
const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

/** Each `@moq/*` entry in the workspace catalog, by package: the lines indented beneath `catalog:`. */
function catalogEntries(workspace: string): Map<string, string> {
  const entries = new Map<string, string>();
  let inCatalog = false;
  for (const line of workspace.split('\n')) {
    // A top-level key starts or ends the catalog; only the lines beneath it are its entries.
    if (/^\S/.test(line)) inCatalog = line.trim() === 'catalog:';
    const entry = inCatalog ? CATALOG_ENTRY.exec(line) : null;
    if (entry?.[1] !== undefined && entry[2] !== undefined) entries.set(entry[1], entry[2]);
  }
  return entries;
}

/** Each version of `name` the lockfile resolves: its `packages:` keys, `'<name>@<version>':`. */
function lockedVersions(lockfile: string, name: string): Set<string> {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const key = new RegExp(`^ {2}'?${escaped}@([^'(:]+)`, 'gm');
  return new Set([...lockfile.matchAll(key)].map(match => match[1] ?? ''));
}

function trackedFiles(): string[] {
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return listed.split('\0').filter(Boolean);
}

/** A tracked file's text, or undefined for one deleted from the working tree, or a submodule. */
function readTracked(file: string): string | undefined {
  try {
    return read(file);
  } catch {
    return undefined;
  }
}

/** The relay and CLI pins, each of the generation. */
function checkPins(): string[] {
  const problems: string[] = [];
  if (!ofGeneration(MOQ_RELAY_VERSION)) {
    problems.push(`MOQ_RELAY_VERSION ${MOQ_RELAY_VERSION} is not of generation ${MOQ_GENERATION}.`);
  }
  if (!ofGeneration(MOQ_CLI_VERSION)) {
    problems.push(`MOQ_CLI_VERSION ${MOQ_CLI_VERSION} is not of generation ${MOQ_GENERATION}.`);
  }
  return problems;
}

/** Each catalog entry off the generation, unless upstream numbers it apart; and @moq/net missing, which is required. */
function checkCatalog(catalog: Map<string, string>): string[] {
  const problems = catalog.has(SHARED) ? [] : [`pnpm-workspace.yaml's catalog has no ${SHARED}.`];
  for (const [name, version] of catalog) {
    if (VERSIONED_APART.has(name) || ofGeneration(version)) continue;
    problems.push(`pnpm-workspace.yaml's catalog has ${name} ${version}, not of generation ${MOQ_GENERATION}.`);
  }
  return problems;
}

/** A workspace package naming its own `@moq/*` version, beside the catalog's. */
function checkManifest(file: string, text: string): string[] {
  return [...text.matchAll(MANIFEST_DEPENDENCY)]
    .filter(([, , version]) => version !== 'catalog:')
    .map(match => `${file}:${lineOf(text, match.index)} pins ${match[1]} ${match[2]}: use "catalog:".`);
}

/** Each moq-relay image a file names that is not the one the fleet runs. */
function checkRelayImages(file: string, text: string): string[] {
  const problems: string[] = [];
  for (const match of text.matchAll(RELAY_IMAGE)) {
    const [image, version, digest] = match;
    // Another version is drift; the same version pinned by another digest is a different image under the same tag.
    const stale = version !== MOQ_RELAY_VERSION || (digest !== undefined && digest !== PINNED_DIGEST);
    if (stale) problems.push(`${file}:${lineOf(text, match.index)} names ${image}; the relay is ${MOQ_RELAY_IMAGE}.`);
  }
  return problems;
}

function checkFiles(files: string[]): string[] {
  return files.flatMap(file => {
    const text = readTracked(file);
    if (text === undefined) return [];
    const manifest = path.basename(file) === 'package.json' ? checkManifest(file, text) : [];
    return [...manifest, ...checkRelayImages(file, text)];
  });
}

function checkLockfile(shared: Set<string>): string[] {
  if (shared.size === 1) return [];
  const found = shared.size === 0 ? 'none' : [...shared].sort().join(', ');
  return [`pnpm-lock.yaml resolves ${shared.size} versions of ${SHARED} (${found}); it must resolve one.`];
}

const catalog = catalogEntries(read('pnpm-workspace.yaml'));
const shared = lockedVersions(read('pnpm-lock.yaml'), SHARED);
const files = trackedFiles();
const problems = [...checkPins(), ...checkCatalog(catalog), ...checkFiles(files), ...checkLockfile(shared)];

if (problems.length > 0) {
  console.error(`MoQ generation ${MOQ_GENERATION}: ${problems.length} problem(s).`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(
  `MoQ generation ${MOQ_GENERATION}: relay ${MOQ_RELAY_IMAGE}, CLI ${MOQ_CLI_VERSION}, ${SHARED} ${[...shared].join('')}; ` +
    `${catalog.size} catalog entries and ${files.length} tracked files agree.`
);
