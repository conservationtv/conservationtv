import type { CallExpression, Node } from '@babel/types';
import type { Lines } from '../calls.ts';
import type { OperationCall, ScreenGuide } from '../guide.ts';
import type { Checkout } from './checkout.ts';
import { asOperationCall, type FoundCall } from './operations.ts';
import type { Project } from './projects.ts';
import { descendants, linesOf, stringOf, syntaxOf } from './syntax.ts';

// A web app's screens stage: its route table (React Router's `routes.ts`: `route(path, module, children)`,
// `index(module)`, `layout(module, children)`) read on both sides, so each URL whose route is new, gone, or drawn by a
// module the pull request changed is listed with the layouts around it; and the API operations each screen asks for,
// found by following what its module imports, name by name, to the queries that call them.

/** A URL of the app and the module that draws it. */
interface Routed {
  path: string;
  file: string;
  layouts: string[];
}

/** Where a route table's entries are resolved from, and the URL and layouts they are under. */
interface Under {
  dir: string;
  path: string;
  layouts: string[];
}

function resolve(dir: string, module: string): string {
  return new URL(module, `file:///${dir}/`).pathname.slice(1);
}

/** `index(module)`: the URL its entries are under, drawn by the module. */
function indexEntry(call: CallExpression, under: Under): Routed[] {
  const module = stringOf(call.arguments[0]);
  return module ? [{ path: under.path || '/', file: resolve(under.dir, module), layouts: under.layouts }] : [];
}

/** `layout(module, children)`: no URL of its own, its children's entries with the module around them. */
function layoutEntries(call: CallExpression, under: Under): Routed[] {
  const module = stringOf(call.arguments[0]);
  const layouts = module ? [...under.layouts, resolve(under.dir, module)] : under.layouts;
  return entriesOf(call.arguments[1], { ...under, layouts });
}

/** `route(path, module, children)`: its own URL, and around its children as their layout. */
function routeEntries(call: CallExpression, under: Under): Routed[] {
  const [first, second, third] = call.arguments;
  const [segment, module] = [stringOf(first), stringOf(second)];
  if (segment === null || !module) return [];
  const path = `${under.path}/${segment}`.replace(/\/+/g, '/');
  const file = resolve(under.dir, module);
  return [
    { path, file, layouts: under.layouts },
    ...entriesOf(third, { ...under, path, layouts: [...under.layouts, file] })
  ];
}

/** The entries of a list of route calls, each with the entries under it. */
function entriesOf(list: Node | undefined, under: Under): Routed[] {
  if (list?.type !== 'ArrayExpression') return [];
  return list.elements.flatMap((element): Routed[] => {
    // Each element is a call of one of the route helpers, by name; anything else declares no entry.
    if (element?.type !== 'CallExpression' || element.callee.type !== 'Identifier') return [];
    const kind = element.callee.name;
    if (kind === 'index') return indexEntry(element, under);
    if (kind === 'layout') return layoutEntries(element, under);
    return kind === 'route' ? routeEntries(element, under) : [];
  });
}

/** Every route a table declares; none when there is no table, or it doesn't parse. */
function routesIn(key: string, file: string, text: string | null): Routed[] {
  const tree = text === null ? null : syntaxOf(key, file, text);
  if (!tree) return [];
  const dir = file.slice(0, file.lastIndexOf('/'));
  for (const node of descendants(tree)) {
    if (node.type !== 'ExportDefaultDeclaration') continue;
    const declared = node.declaration;
    const list =
      declared.type === 'TSSatisfiesExpression' || declared.type === 'TSAsExpression' ? declared.expression : declared;
    return entriesOf(list, { dir, path: '', layouts: [] });
  }
  return [];
}

/** The names a declaration gives: each plain binding of a `const`, or its own. */
function namesOf(node: Node): string[] {
  const ids =
    node.type === 'VariableDeclaration' ? node.declarations.map(each => each.id) : ['id' in node ? node.id : null];
  return ids.flatMap(id => (id?.type === 'Identifier' ? [id.name] : []));
}

/** The top-level declarations of a file, exported or not, by name. */
function declarations(tree: Node): Map<string, Lines> {
  const found = new Map<string, Lines>();
  if (tree.type !== 'Program') return found;
  for (const statement of tree.body) {
    // What the statement declares: itself, or what it exports.
    const exported = statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration';
    const node = exported ? statement.declaration : statement;
    if (!node) continue;
    for (const name of namesOf(node)) found.set(name, linesOf(statement));
  }
  return found;
}

/** What a file imports from its own project, by the name each import has in the file: the module, and the name there. */
function imports(tree: Node, file: string, project: Project): Map<string, [string, string]> {
  const found = new Map<string, [string, string]>();
  for (const node of tree.type === 'Program' ? tree.body : []) {
    // Named imports of the project's own modules: by its `@/` alias for `src/`, or relative to the file.
    if (node.type !== 'ImportDeclaration') continue;
    const source = node.source.value;
    const target = source.startsWith('@/')
      ? `${project.dir}/src/${source.slice(2)}`
      : source.startsWith('.')
        ? resolve(file.slice(0, file.lastIndexOf('/')), source)
        : null;
    if (!target) continue;
    for (const specifier of node.specifiers) {
      if (specifier.type !== 'ImportSpecifier') continue;
      const original = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
      found.set(specifier.local.name, [target, original]);
    }
  }
  return found;
}

/** How far imports are followed from a screen: its module, what that renders, and the queries behind those. */
const MAX_DEPTH = 4;

interface Context {
  checkout: Checkout;
  project: Project;
  /** Every found call, by the file it is in. */
  calls: ReadonlyMap<string, readonly FoundCall[]>;
}

/** A module as written, with or without its extension. */
function moduleFile(checkout: Checkout, target: string): string | null {
  return (
    [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`].find(each => checkout.head(each) !== null) ?? null
  );
}

/** The modules some lines of a file name of what it imports, each with the names those lines want of it. */
function followedFrom(context: Context, tree: Node, file: string, body: string): Map<string, string[]> {
  const followed = new Map<string, string[]>();
  for (const [local, [target, original]] of imports(tree, file, context.project)) {
    // Only what these declarations name is followed, each import to the declaration it names.
    if (!new RegExp(`\\b${local}\\b`).test(body)) continue;
    const module = moduleFile(context.checkout, target);
    if (module) followed.set(module, [...(followed.get(module) ?? []), original]);
  }
  return followed;
}

/**
 * The calls reachable from some declarations of a file (all of it, when `names` is null): those within them, and
 * those reachable from whatever they name of what the file imports.
 */
function reach(
  context: Context,
  file: string,
  names: readonly string[] | null,
  seen: Set<string>,
  depth: number
): FoundCall[] {
  const key = `${file}:${names?.join(',') ?? '*'}`;
  const text = context.checkout.head(file);
  const tree = text === null || seen.has(key) || depth > MAX_DEPTH ? null : syntaxOf(`head:${file}`, file, text);
  if (!tree || text === null) return [];
  seen.add(key);
  const declared = declarations(tree);
  const ranges =
    names === null ? [{ start: 1, end: Number.MAX_SAFE_INTEGER }] : names.flatMap(name => declared.get(name) ?? []);
  const within = (line: number) => ranges.some(range => line >= range.start && line <= range.end);
  const lines = text.split('\n');
  const body = lines.filter((_, index) => within(index + 1)).join('\n');
  const own = (context.calls.get(file) ?? []).filter(call => within(call.line));
  const followed = followedFrom(context, tree, file, body);
  const beyond = [...followed].flatMap(([module, wanted]) => reach(context, module, wanted, seen, depth + 1));
  return [...own, ...beyond];
}

/** The operations a screen's module reaches, each once, changed ones first. */
function callsOf(context: Context, file: string): OperationCall[] {
  const found = reach(context, file, null, new Set(), 0).map(asOperationCall);
  const unique = [...new Map(found.map(call => [`${call.page} ${call.operation}`, call])).values()];
  return unique.toSorted((a, b) => Number(b.changed) - Number(a.changed) || a.operation.localeCompare(b.operation));
}

/** The screens of a web app the pull request touches: a new or removed route, or one whose module changed. */
export function screenGuides(context: Context): ScreenGuide[] {
  const { checkout, project } = context;
  const table = `${project.dir}/src/routes.ts`;
  const now = routesIn(`head:${table}`, table, checkout.head(table));
  const was = routesIn(`base:${table}`, table, checkout.before(table));
  const identity = (route: Routed) => `${route.path} ${route.file}`;
  const had = new Set(was.map(identity));
  const has = new Set(now.map(identity));
  const changed = new Set(checkout.changed.map(file => file.path));
  const kept = now.flatMap((route): ScreenGuide[] => {
    const added = !had.has(identity(route));
    if (!added && !changed.has(route.file)) return [];
    return [{ ...route, change: added ? 'added' : 'changed', calls: callsOf(context, route.file), shots: [] }];
  });
  const gone = was
    .filter(route => !has.has(identity(route)))
    .map((route): ScreenGuide => ({ ...route, change: 'removed', calls: [], shots: [] }));
  return [...kept, ...gone];
}
