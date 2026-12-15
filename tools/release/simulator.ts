// The camera simulator (apps/simulator) has a version of its own, apart from the repository's (release.ts): its engine's
// crate and its desktop app's carry it, and Tauri gives the app the latter's (tauri.conf.json leaves it out). A GitHub
// release `simulator-vX.Y.Z` publishes it (.github/workflows/simulator-release.yml). Run with Node, which strips the
// types:
//
//   node tools/release/simulator.ts prepare <major|minor|patch|X.Y.Z>
//     Sets the version, for a release PR.
//   node tools/release/simulator.ts verify <tag>
//     The release workflow's first check: the tag is the prepared version, on main.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const PREFIX = 'simulator-v';
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MANIFEST_VERSION = /^(version = )"([^"]*)"/m;

interface VersionedCrate {
  name: string;
  manifest: string;
}

const CRATES: VersionedCrate[] = [
  { name: 'axis-simulator', manifest: 'apps/simulator/engine/Cargo.toml' },
  { name: 'axis-simulator-desktop', manifest: 'apps/simulator/desktop/src-tauri/Cargo.toml' }
];

type Bump = 'major' | 'minor' | 'patch';
const BUMPS = new Set<string>(['major', 'minor', 'patch']);
function isBump(value: string): value is Bump {
  return BUMPS.has(value);
}

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function parse(version: string): [number, number, number] {
  const match = VERSION.exec(version);
  if (!match) throw new Error(`Not a version: ${version}. Use X.Y.Z, or major, minor or patch.`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a: string, b: string): number {
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return left[index]! - right[index]!;
  return 0;
}

function bumped(version: string, bump: Bump): string {
  const [major, minor, patch] = parse(version);
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function versionOf(crate: VersionedCrate): string {
  const version = MANIFEST_VERSION.exec(readFileSync(join(root, crate.manifest), 'utf8'))?.[2];
  if (version === undefined) throw new Error(`${crate.manifest} has no version`);
  return version;
}

/**
 * Set a crate's version: its manifest's `version` line, and its entry in Cargo.lock, which `--locked` builds otherwise
 * refuse as out of date.
 */
function setCrateVersion(crate: VersionedCrate, version: string): void {
  const rewrite = (file: string, pattern: RegExp) => {
    const path = join(root, file);
    const text = readFileSync(path, 'utf8');
    if (!pattern.test(text)) throw new Error(`${file} has no version to set for ${crate.name}`);
    writeFileSync(path, text.replace(pattern, `$1"${version}"`));
  };
  rewrite(crate.manifest, MANIFEST_VERSION);
  rewrite('Cargo.lock', new RegExp(`^(name = "${crate.name}"\nversion = )"[^"]*"`, 'm'));
}

/** The version of the latest simulator release reachable from HEAD, if any. */
function lastRelease(): string | undefined {
  const versions = git('tag', '--merged', 'HEAD', '--list', `${PREFIX}*`)
    .split('\n')
    .map(tag => tag.slice(PREFIX.length))
    .filter(version => VERSION.test(version));
  return versions.sort(compare).at(-1);
}

/** The version asked for, or the last release (before the first, the crates' version) bumped as asked. */
function prepare(requested: string | undefined): void {
  if (requested === undefined) throw new Error('Name the version: X.Y.Z, or major, minor or patch.');
  const last = lastRelease();
  const version = isBump(requested) ? bumped(last ?? versionOf(CRATES[0]!), requested) : parse(requested).join('.');
  if (last !== undefined && compare(version, last) <= 0) throw new Error(`${version} is not newer than ${last}`);
  for (const crate of CRATES) setCrateVersion(crate, version);
  const tag = `${PREFIX}${version}`;
  console.log(`
Prepared ${tag}${last === undefined ? '' : ` (last release ${PREFIX}${last})`}.
Commit the versions as "Release ${tag}" in a pull request. Once it merges, publish the release from the merge commit,
which tags it and runs the simulator's release workflow. Not as the latest release: that stays the repository's own.

  gh release create ${tag} --target <merge commit> --title "Camera Simulator ${version}" --latest=false --generate-notes`);
}

/** The tag is a simulator version, both crates have it, and its commit is on main. */
function verify(tag: string | undefined): void {
  if (tag === undefined || !tag.startsWith(PREFIX)) throw new Error(`Pass the release tag, for example ${PREFIX}1.0.0`);
  const version = parse(tag.slice(PREFIX.length)).join('.');
  for (const crate of CRATES) {
    const has = versionOf(crate);
    if (has !== version) throw new Error(`${crate.manifest} has version ${has}, not ${version}`);
  }
  try {
    git('merge-base', '--is-ancestor', 'HEAD', 'origin/main');
  } catch {
    throw new Error(`${tag} is not on main: release only commits main already has.`);
  }
  console.log(`${tag} matches the prepared version and is on main.`);
}

const [command, argument] = process.argv.slice(2);
try {
  if (command === 'prepare') prepare(argument);
  else if (command === 'verify') verify(argument);
  else throw new Error('Usage: node tools/release/simulator.ts <prepare <major|minor|patch|X.Y.Z>|verify <tag>>');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
