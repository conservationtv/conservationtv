import type { Change, DependencyChange, EnvironmentChange, ScriptChange } from '../guide.ts';
import type { ChangedFile, Checkout } from './checkout.ts';
import { dependencyGroups, manifestOf, type Manifest, type Project } from './projects.ts';

// The first stage of a page: what the project installs (its package.json's dependencies, with what a `catalog:` entry
// stands for on each side), what it runs (its scripts), and the names it reads from its environment that the pull
// request adds or takes away, found in the files that declare them.

/** pnpm-workspace.yaml's `catalog:` block, as names to versions. Only the block's own lines are read. */
export function catalogOf(text: string | null): Map<string, string> {
  const catalog = new Map<string, string>();
  let inside = false;
  for (const line of (text ?? '').split('\n')) {
    // The block runs from `catalog:` to the next line that isn't indented, a comment or blank.
    if (/^catalog:\s*$/.test(line)) {
      inside = true;
      continue;
    }
    if (inside && /^\S/.test(line)) inside = false;
    const entry = inside ? line.match(/^\s+['"]?([^'":\s]+)['"]?:\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/) : null;
    if (entry?.[1] && entry[2]) catalog.set(entry[1], entry[2]);
  }
  return catalog;
}

/** Both sides of the workspace's catalog. */
export interface Catalogs {
  before: Map<string, string>;
  after: Map<string, string>;
}

export function catalogsOf(checkout: Checkout): Catalogs {
  return {
    before: catalogOf(checkout.before('pnpm-workspace.yaml')),
    after: catalogOf(checkout.head('pnpm-workspace.yaml'))
  };
}

/** How one side's entry differs from the other's: added, removed, or changed. */
function changeOf(before: string | undefined, after: string | undefined): Change {
  if (before === undefined) return 'added';
  return after === undefined ? 'removed' : 'changed';
}

/** What a `catalog:` entry stands for, when the entry is one. */
function resolved(spec: string | undefined, name: string, catalog: Map<string, string>): string | null {
  return spec?.startsWith('catalog:') ? (catalog.get(name) ?? null) : null;
}

/** One group's dependencies that differ between two manifests, or whose catalog version moved under them. */
function groupChanges(
  group: (typeof dependencyGroups)[number],
  manifests: [Manifest, Manifest],
  catalogs: Catalogs
): DependencyChange[] {
  const [before, after] = [manifests[0][group] ?? {}, manifests[1][group] ?? {}];
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].toSorted();
  return names.flatMap((name): DependencyChange[] => {
    // Kept when what the manifest says differs between the sides, or what its catalog entry stands for does.
    const catalogBefore = resolved(before[name], name, catalogs.before);
    const catalogAfter = resolved(after[name], name, catalogs.after);
    if (before[name] === after[name] && catalogBefore === catalogAfter) return [];
    return [
      {
        name,
        group,
        change: changeOf(before[name], after[name]),
        before: before[name] ?? null,
        after: after[name] ?? null,
        catalogBefore,
        catalogAfter,
        workspace: (after[name] ?? before[name] ?? '').startsWith('workspace:')
      }
    ];
  });
}

/** A project's manifest at the merge base and at the head. */
function manifests(checkout: Checkout, project: Project): [Manifest, Manifest] {
  const file = project.dir ? `${project.dir}/package.json` : 'package.json';
  return [manifestOf(checkout.before(file)), manifestOf(checkout.head(file))];
}

export function dependencyChanges(checkout: Checkout, project: Project, catalogs: Catalogs): DependencyChange[] {
  const sides = manifests(checkout, project);
  return dependencyGroups.flatMap(group => groupChanges(group, sides, catalogs));
}

/** The catalog entries that differ, for the repository's own page: each is every project's that uses it. */
export function catalogChanges(catalogs: Catalogs): DependencyChange[] {
  const names = [...new Set([...catalogs.before.keys(), ...catalogs.after.keys()])].toSorted();
  return names.flatMap((name): DependencyChange[] => {
    const [before, after] = [catalogs.before.get(name), catalogs.after.get(name)];
    if (before === after) return [];
    return [
      {
        name,
        group: 'catalog',
        change: changeOf(before, after),
        before: before ?? null,
        after: after ?? null,
        catalogBefore: null,
        catalogAfter: null,
        workspace: false
      }
    ];
  });
}

export function scriptChanges(checkout: Checkout, project: Project): ScriptChange[] {
  const [before, after] = manifests(checkout, project).map(manifest => manifest.scripts ?? {});
  const names = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].toSorted();
  return names.flatMap((name): ScriptChange[] => {
    // Only a script whose command differs: one that a side lacks is added or removed.
    const [was, is] = [before?.[name], after?.[name]];
    if (was === is) return [];
    return [{ name, change: changeOf(was, is), before: was ?? null, after: is ?? null }];
  });
}

/** The files a project declares its environment in. */
const declares =
  /(?:^|\/)(?:\.dev\.vars\.example|\.env[^/]*|cloudflare\.config\.ts|wrangler\.(?:toml|jsonc?)|docker-compose[^/]*\.ya?ml|env\/[^/]+\.ts)$/;

/** A name declared on a line: `NAME=…` in a dotenv file, `NAME: …` in a config, with how it is bound when it says. */
const declaration = /^\s*(?:-\s+)?(?:export\s+)?['"]?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[A-Z]{4,})['"]?\s*[:=]\s*(.*)$/;

/** A line of a patch that adds or removes a declaration. */
interface Declared {
  name: string;
  change: EnvironmentChange['change'];
  line: number;
  kind: string | null;
}

/** How a declaration binds its name, where the line says: `bindings.secret()`, `bindings.r2({…})`. */
function bindingKind(value: string): string | null {
  return value.match(/\bbindings\.(\w+)\(/)?.[1] ?? null;
}

/** The declaration a line of a patch adds or removes, at its side's line; null when the line declares nothing. */
function declaredOn(line: string, base: number, head: number): Declared | null {
  const added = line.startsWith('+');
  const match = added || line.startsWith('-') ? line.slice(1).match(declaration) : null;
  if (!match?.[1]) return null;
  return {
    name: match[1],
    change: added ? 'added' : 'removed',
    line: added ? head : base,
    kind: bindingKind(match[2] ?? '')
  };
}

/** The declarations a patch adds and removes, each at its line: the head's for an addition, the base's for a removal. */
function declaredIn(patch: string): Declared[] {
  const found: Declared[] = [];
  let [base, head] = [0, 0];
  for (const line of patch.split('\n')) {
    // A hunk header sets both sides' line numbers; each line after it moves the side or sides it is on.
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
    if (hunk) {
      [base, head] = [Number(hunk[1]), Number(hunk[2])];
      continue;
    }
    const declared = declaredOn(line, base, head);
    if (declared) found.push(declared);
    if (!line.startsWith('-')) head += 1;
    if (!line.startsWith('+')) base += 1;
  }
  return found;
}

/**
 * The names a project's environment files add or take away. A name a file both adds and removes was only moved or
 * reworded there, so it is left out.
 */
export function environmentChanges(checkout: Checkout, files: readonly ChangedFile[]): EnvironmentChange[] {
  return files
    .filter(file => declares.test(file.path))
    .flatMap(file => {
      const declared = declaredIn(checkout.patch(file.path) ?? '');
      const added = new Set(declared.filter(each => each.change === 'added').map(each => each.name));
      const removed = new Set(declared.filter(each => each.change === 'removed').map(each => each.name));
      const seen = new Set<string>();
      return declared
        .filter(each => added.has(each.name) !== removed.has(each.name))
        .filter(each => !seen.has(each.name) && Boolean(seen.add(each.name)))
        .map(each => ({ ...each, path: file.path }));
    });
}
