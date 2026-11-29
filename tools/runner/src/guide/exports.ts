import type { Node } from '@babel/types';
import { z } from 'zod';
import type { Lines } from '../calls.ts';
import type { ExportGuide, Usage } from '../guide.ts';
import { git } from '../workspace.ts';
import { covers, touches, type Checkout } from './checkout.ts';
import { usageAt } from './operations.ts';
import type { Manifest, Project } from './projects.ts';
import { descendants, excerpt, linesOf, syntaxOf } from './syntax.ts';

// A library's public API stage: what its package.json's `exports` let other packages import, followed through each
// entry's re-exports to where it is declared; which of those the pull request added, changed or took away; and every
// place the rest of the workspace imports and uses one.

/** Something a package exports: under what name, from which entry, and where it is declared. */
interface Exported {
  name: string;
  kind: string;
  entry: string;
  path: string;
  lines: Lines;
}

/** One side of the checkout, read by path. */
interface Side {
  key: 'head' | 'base';
  read(file: string): string | null;
}

/** A declaration found in a file, by the name it declares. */
type Declared = Omit<Exported, 'entry'>;

const declarationKinds = new Map([
  ['FunctionDeclaration', 'function'],
  ['ClassDeclaration', 'class'],
  ['TSTypeAliasDeclaration', 'type'],
  ['TSInterfaceDeclaration', 'interface'],
  ['TSEnumDeclaration', 'enum']
]);

/** What a declaration declares: one thing, or each binding of a `const`. */
function declaredBy(node: Node, path: string): Declared[] {
  if (node.type === 'VariableDeclaration') {
    return node.declarations.flatMap(each =>
      each.id.type === 'Identifier' ? [{ name: each.id.name, kind: node.kind, path, lines: linesOf(node) }] : []
    );
  }
  const kind = declarationKinds.get(node.type);
  const name = 'id' in node && node.id?.type === 'Identifier' ? node.id.name : null;
  return kind && name ? [{ name, kind, path, lines: linesOf(node) }] : [];
}

/** The file a relative import names, among those the side has: as written, as TypeScript, or as a folder's index. */
function resolveModule(side: Side, from: string, specifier: string): string | null {
  const target = new URL(specifier, `file:///${from}`).pathname.slice(1);
  const bare = target.replace(/\.[cm]?jsx?$/, '');
  const candidates = [target, `${bare}.ts`, `${bare}.tsx`, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`];
  return candidates.find(candidate => side.read(candidate) !== null) ?? null;
}

/** An export specifier's two names: what it is called here, and what it is exported as. */
function specifierNames(specifier: Node): [string, string] | null {
  if (specifier.type !== 'ExportSpecifier') return null;
  const exported = specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value;
  return [specifier.local.name, exported];
}

/** The names an export statement picks out of some declarations, each under the name it exports it as. */
function picked(specifiers: readonly Node[], declarations: ReadonlyMap<string, Declared>): [string, Declared][] {
  const pairs = specifiers.map(specifierNames).filter(names => names !== null);
  return pairs.flatMap(([from, as]): [string, Declared][] => {
    const declared = declarations.get(from);
    return declared ? [[as, { ...declared, name: as }]] : [];
  });
}

/** A file being read for its exports: the side it is on, its path, and the files already followed on the way to it. */
interface Followed {
  side: Side;
  file: string;
  seen: Set<string>;
}

/** Everything the file a statement exports from exports; nothing when the side has no such file. */
function exportsFrom(followed: Followed, source: string): Map<string, Declared> {
  const target = resolveModule(followed.side, followed.file, source);
  return target ? fileExports(followed.side, target, followed.seen) : new Map<string, Declared>();
}

/**
 * What one statement of a file exports, by name: a declaration exported where it stands, names exported from here or
 * elsewhere, or everything of another file. `local` is what the file itself declares.
 */
function statementExports(followed: Followed, node: Node, local: ReadonlyMap<string, Declared>): [string, Declared][] {
  if (node.type === 'ExportAllDeclaration') return [...exportsFrom(followed, node.source.value)];
  if (node.type !== 'ExportNamedDeclaration') return [];
  if (node.source) return picked(node.specifiers, exportsFrom(followed, node.source.value));
  const declared = node.declaration ? declaredBy(node.declaration, followed.file) : [];
  return [...declared.map((each): [string, Declared] => [each.name, each]), ...picked(node.specifiers, local)];
}

/** Everything a file exports, by the name it is exported under, followed through re-exports to its declaration. */
function fileExports(side: Side, file: string, seen: Set<string>): Map<string, Declared> {
  const found = new Map<string, Declared>();
  const text = side.read(file);
  const tree = text === null || seen.has(file) ? null : syntaxOf(`${side.key}:${file}`, file, text);
  if (!tree || tree.type !== 'Program') return found;
  seen.add(file);
  const local = new Map(tree.body.flatMap(node => declaredBy(node, file)).map(each => [each.name, each]));
  for (const node of tree.body) {
    for (const [name, each] of statementExports({ side, file, seen }, node, local)) found.set(name, each);
  }
  return found;
}

/** A path as a manifest's `exports` writes one. */
const PathSchema = z.string();
type Path = z.output<typeof PathSchema>;

/** The conditions a subpath of `exports` is given in place of a plain path; none, for anything else. */
const ConditionsSchema = z.union([z.array(z.json()), z.record(z.string(), z.json())]).catch([]);
type Conditions = z.output<typeof ConditionsSchema>;

/** The paths among a subpath's conditions, in the order they are written. */
function conditionPaths(conditions: Conditions): Path[] {
  return Object.values(conditions).flatMap(each => PathSchema.safeParse(each).data ?? []);
}

/** A package's entries: each subpath its `exports` names, with the file it resolves to. */
function entriesOf(manifest: Manifest): [string, string][] {
  const { exports } = manifest;
  if (exports === undefined) return [['.', manifest.main ?? './src/index.ts']];
  const whole = PathSchema.safeParse(exports);
  if (whole.success) return [['.', whole.data]];
  return Object.entries(exports).flatMap(([subpath, value]): [string, string][] => {
    // A plain path, or conditions: the first of them that is a path.
    const plain = PathSchema.safeParse(value);
    const paths: Path[] = plain.success ? [plain.data] : conditionPaths(ConditionsSchema.parse(value));
    return paths[0] ? [[subpath, paths[0]]] : [];
  });
}

/** Everything a project exports on one side, entry by entry. */
function exportsOf(side: Side, project: Project, manifest: Manifest): Exported[] {
  return entriesOf(manifest).flatMap(([entry, file]) => {
    const resolved = `${project.dir}/${file.replace(/^\.\//, '')}`;
    return [...fileExports(side, resolved, new Set()).values()].map(each => ({ ...each, entry }));
  });
}

/** The names a file imports from a package, by what each is called in the file. */
function importedFrom(tree: Node, name: string): Map<string, string> {
  const imported = new Map<string, string>();
  for (const node of descendants(tree)) {
    // Named imports from the package or a subpath of it: a default or namespace import names no export of its own.
    if (node.type !== 'ImportDeclaration') continue;
    if (node.source.value !== name && !node.source.value.startsWith(`${name}/`)) continue;
    for (const specifier of node.specifiers) {
      if (specifier.type !== 'ImportSpecifier') continue;
      const original = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
      imported.set(original, specifier.local.name);
    }
  }
  return imported;
}

/** How many uses of one export are kept from one file. */
const USES_PER_FILE = 3;

interface Context {
  checkout: Checkout;
  projects: readonly Project[];
  project: Project;
}

/** Where the rest of the workspace uses each of a package's exports, by the export's name. */
function usesOf(context: Context, names: ReadonlySet<string>): Map<string, Usage[]> {
  const { checkout, project, projects } = context;
  const uses = new Map<string, Usage[]>();
  const importing = git(checkout.root, ['grep', '-l', '-F', `'${project.name}`, '--', '*.ts', '*.tsx']).split('\n');
  for (const file of importing.filter(each => each && !each.startsWith(`${project.dir}/`))) {
    // Each line, past the imports, that says one of the names the file imported from the package.
    const text = checkout.head(file) ?? '';
    const tree = syntaxOf(`head:${file}`, file, text);
    if (!tree) continue;
    const lines = text.split('\n');
    for (const [original, local] of importedFrom(tree, project.name)) {
      if (!names.has(original)) continue;
      const word = new RegExp(`\\b${local}\\b`);
      const at = lines.flatMap((line, index) =>
        word.test(line) && !/^\s*(?:import\b|[\w$,\s]*$)/.test(line) ? [index + 1] : []
      );
      const found = at.slice(0, USES_PER_FILE).map(line => usageAt(checkout, projects, file, line));
      uses.set(original, [...(uses.get(original) ?? []), ...found]);
    }
  }
  return uses;
}

/** A library's exports the pull request added, changed or took away, each with where the workspace uses it. */
export function exportGuides(context: Context, before: Manifest): ExportGuide[] {
  const { checkout, project } = context;
  const head: Side = { key: 'head', read: file => checkout.head(file) };
  const base: Side = { key: 'base', read: file => checkout.before(file) };
  const now = exportsOf(head, project, project.manifest);
  const was = exportsOf(base, project, before);
  const had = new Set(was.map(each => `${each.entry} ${each.name}`));
  const has = new Set(now.map(each => `${each.entry} ${each.name}`));
  const touched = now.filter(
    each => !had.has(`${each.entry} ${each.name}`) || touches(checkout.changedLines(each.path), each.lines)
  );
  const uses = usesOf(context, new Set(touched.map(each => each.name)));
  const guide = (each: Exported, change: ExportGuide['change'], text: string | null): ExportGuide => ({
    name: each.name,
    kind: each.kind,
    change,
    entry: each.entry,
    path: each.path,
    lines: each.lines,
    signature: excerpt(text ?? '', { start: each.lines.start, end: Math.min(each.lines.end, each.lines.start + 7) }),
    usedBy: change === 'removed' ? [] : (uses.get(each.name) ?? [])
  });
  const kept = touched.map(each => {
    const added = !had.has(`${each.entry} ${each.name}`) || covers(checkout.changedLines(each.path), each.lines);
    return guide(each, added ? 'added' : 'changed', checkout.head(each.path));
  });
  const gone = was
    .filter(each => !has.has(`${each.entry} ${each.name}`))
    .map(each => guide(each, 'removed', checkout.before(each.path)));
  return [...kept, ...gone].toSorted((a, b) => a.path.localeCompare(b.path) || a.lines.start - b.lines.start);
}
