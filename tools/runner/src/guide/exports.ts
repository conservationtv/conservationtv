import type { Node } from '@babel/types';
import { z } from 'zod';
import type { Lines } from '../calls.ts';
import type { ExportGuide, Usage } from '../guide.ts';
import { gitGrep } from '../workspace.ts';
import { covers, touches, type Checkout } from './checkout.ts';
import { usageAt } from './operations.ts';
import type { Manifest, Project } from './projects.ts';
import { descendants, excerpt, linesOf, syntaxOf } from './syntax.ts';

interface Exported {
  name: string;
  kind: string;
  entry: string;
  path: string;
  lines: Lines;
}

interface Side {
  key: 'head' | 'base';
  read(file: string): string | null;
}

type Declared = Omit<Exported, 'entry'>;

const declarationKinds = new Map([
  ['FunctionDeclaration', 'function'],
  ['ClassDeclaration', 'class'],
  ['TSTypeAliasDeclaration', 'type'],
  ['TSInterfaceDeclaration', 'interface'],
  ['TSEnumDeclaration', 'enum']
]);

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

function resolveModule(side: Side, from: string, specifier: string): string | null {
  const target = new URL(specifier, `file:///${from}`).pathname.slice(1);
  const bare = target.replace(/\.[cm]?jsx?$/, '');
  const candidates = [target, `${bare}.ts`, `${bare}.tsx`, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`];
  return candidates.find(candidate => side.read(candidate) !== null) ?? null;
}

function specifierNames(specifier: Node): [string, string] | null {
  if (specifier.type !== 'ExportSpecifier') return null;
  const exported = specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value;
  return [specifier.local.name, exported];
}

function picked(specifiers: readonly Node[], declarations: ReadonlyMap<string, Declared>): [string, Declared][] {
  const pairs = specifiers.map(specifierNames).filter(names => names !== null);
  return pairs.flatMap(([from, as]): [string, Declared][] => {
    const declared = declarations.get(from);
    return declared ? [[as, { ...declared, name: as }]] : [];
  });
}

interface Followed {
  side: Side;
  file: string;
  seen: Set<string>;
}

function exportsFrom(followed: Followed, source: string): Map<string, Declared> {
  const target = resolveModule(followed.side, followed.file, source);
  return target ? fileExports(followed.side, target, followed.seen) : new Map<string, Declared>();
}

function statementExports(followed: Followed, node: Node, local: ReadonlyMap<string, Declared>): [string, Declared][] {
  if (node.type === 'ExportAllDeclaration') return [...exportsFrom(followed, node.source.value)];
  if (node.type !== 'ExportNamedDeclaration') return [];
  if (node.source) return picked(node.specifiers, exportsFrom(followed, node.source.value));
  const declared = node.declaration ? declaredBy(node.declaration, followed.file) : [];
  return [...declared.map((each): [string, Declared] => [each.name, each]), ...picked(node.specifiers, local)];
}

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

const PathSchema = z.string();
type Path = z.output<typeof PathSchema>;

/** The conditions a subpath of `exports` is given in place of a plain path; none, for anything else. */
const ConditionsSchema = z.union([z.array(z.json()), z.record(z.string(), z.json())]).catch([]);
type Conditions = z.output<typeof ConditionsSchema>;

function conditionPaths(conditions: Conditions): Path[] {
  return Object.values(conditions).flatMap(each => PathSchema.safeParse(each).data ?? []);
}

function entriesOf(manifest: Manifest): [string, string][] {
  const { exports } = manifest;
  if (exports === undefined) return [['.', manifest.main ?? './src/index.ts']];
  const whole = PathSchema.safeParse(exports);
  if (whole.success) return [['.', whole.data]];
  return Object.entries(exports).flatMap(([subpath, value]): [string, string][] => {
    const plain = PathSchema.safeParse(value);
    const paths: Path[] = plain.success ? [plain.data] : conditionPaths(ConditionsSchema.parse(value));
    return paths[0] ? [[subpath, paths[0]]] : [];
  });
}

function exportsOf(side: Side, project: Project, manifest: Manifest): Exported[] {
  return entriesOf(manifest).flatMap(([entry, file]) => {
    const resolved = `${project.dir}/${file.replace(/^\.\//, '')}`;
    return [...fileExports(side, resolved, new Set()).values()].map(each => ({ ...each, entry }));
  });
}

function importedFrom(tree: Node, name: string): Map<string, string> {
  const imported = new Map<string, string>();
  for (const node of descendants(tree)) {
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

const USES_PER_FILE = 3;

interface Context {
  checkout: Checkout;
  projects: readonly Project[];
  project: Project;
}

function usesOf(context: Context, names: ReadonlySet<string>): Map<string, Usage[]> {
  const { checkout, project, projects } = context;
  const uses = new Map<string, Usage[]>();
  const importing = gitGrep(checkout.root, ['-l', '-F', `'${project.name}`, '--', '*.ts', '*.tsx']);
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
