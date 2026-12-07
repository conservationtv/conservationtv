import type { Node } from '@babel/types';
import type { CallTree, ChangedUnit, Lines } from '../calls.ts';
import type { RouteGuide, RouteStep } from '../guide.ts';
import { touches, type Checkout } from './checkout.ts';
import type { Project } from './projects.ts';
import { descendants, linesOf, stringOf, syntaxOf, textOf } from './syntax.ts';

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

export interface DeclaredRoute {
  file: string;
  method: string;
  local: string;
  operation: string | null;
  /** From its method call to the end of its handler. */
  lines: Lines;
  steps: string[];
}

function property(object: Node, name: string): Node | null {
  if (object.type !== 'ObjectExpression') return null;
  for (const each of object.properties) {
    if (each.type !== 'ObjectProperty') continue;
    const key = each.key.type === 'Identifier' ? each.key.name : stringOf(each.key);
    if (key === name) return each.value;
  }
  return null;
}

function versionIn(object: Node): number {
  if (object.type !== 'ObjectExpression') return 1;
  for (const each of object.properties) {
    const call = each.type === 'SpreadElement' ? each.argument : null;
    const first = call?.type === 'CallExpression' ? call.arguments[0] : null;
    if (first?.type === 'NumericLiteral') return first.value;
  }
  return 1;
}

function operationOf(argument: Node): string | null {
  if (argument.type !== 'CallExpression' || !argument.arguments[0]) return null;
  const id = stringOf(property(argument.arguments[0], 'operationId'));
  return id ? `${id}@${versionIn(argument.arguments[0])}` : null;
}

function isFunction(node: Node | undefined): boolean {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function stepLabel(text: string, node: Node): string {
  const label = textOf(text, node).replace(/\s+/g, ' ');
  return label.length > 72 ? `${label.slice(0, 71)}…` : label;
}

function routeOf(file: string, text: string, node: Node): DeclaredRoute | null {
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return null;
  const name = node.callee.property.type === 'Identifier' ? node.callee.property.name : '';
  const local = stringOf(node.arguments[0]);
  if (!METHODS.has(name) || local === null) return null;
  const rest = node.arguments.slice(1);
  const described = rest.map(operationOf).find(operation => operation !== null) ?? null;
  const steps = rest.filter((argument, index) => {
    const handler = index === rest.length - 1 && isFunction(argument);
    return !handler && operationOf(argument) === null;
  });
  return {
    file,
    method: name.toUpperCase(),
    local,
    operation: described,
    lines: { start: linesOf(node.callee.property).start, end: linesOf(node).end },
    steps: steps.map(step => stepLabel(text, step))
  };
}

/** Every route a file declares, in the order it declares them. */
export function declaredRoutes(key: string, file: string, text: string | null): DeclaredRoute[] {
  const tree = text === null ? null : syntaxOf(key, file, text);
  if (!tree || text === null) return [];
  const routes = [...descendants(tree)].map(node => routeOf(file, text, node)).filter(route => route !== null);
  return routes.toSorted((a, b) => a.lines.start - b.lines.start);
}

interface ImportedRouter {
  name: string;
  file: string;
}

function importedRouter(node: Node, file: string): ImportedRouter | null {
  if (node.type !== 'ImportDeclaration') return null;
  const name = node.specifiers.find(each => each.type === 'ImportDefaultSpecifier')?.local.name;
  const from = new URL(node.source.value, `file:///${file}`).pathname.slice(1);
  return name && node.source.value.startsWith('.') ? { name, file: from } : null;
}

interface Mount {
  router: string;
  prefix: string;
}

function mountIn(node: Node): Mount | null {
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return null;
  const named = node.callee.property;
  const [prefix, router] = node.arguments;
  if (named.type !== 'Identifier' || named.name !== 'route' || router?.type !== 'Identifier') return null;
  return { router: router.name, prefix: stringOf(prefix) ?? '' };
}

function fileMounts(tree: Node, file: string): [string, string][] {
  const imported = new Map<string, string>();
  const mounts: [string, string][] = [];
  for (const node of descendants(tree)) {
    const router = importedRouter(node, file);
    if (router) imported.set(router.name, router.file);
    const mount = mountIn(node);
    const target = mount ? imported.get(mount.router) : undefined;
    if (mount && target) mounts.push([target, mount.prefix]);
  }
  return mounts;
}

export function mountsOf(checkout: Checkout, project: Project): Map<string, string> {
  const mounts = new Map<string, string>();
  for (const app of ['src/app.ts', 'src/api/app.ts', 'src/index.ts']) {
    const file = `${project.dir}/${app}`;
    const text = checkout.head(file);
    const tree = text === null ? null : syntaxOf(`head:${file}`, file, text);
    if (!tree) continue;
    for (const [target, prefix] of fileMounts(tree, file)) mounts.set(target, prefix);
  }
  return mounts;
}

/** A route's path as it is served: where its file is mounted, then its own. */
export function servedPath(mounts: ReadonlyMap<string, string>, route: DeclaredRoute): string {
  const joined = `${mounts.get(route.file) ?? ''}/${route.local}`.replace(/\/+/g, '/');
  return joined.length > 1 ? joined.replace(/\/$/, '') : joined;
}

function identity(route: DeclaredRoute): string {
  return route.operation ?? `${route.method} ${route.local}`;
}

function stepsOf(before: readonly string[], after: readonly string[]): RouteStep[] {
  const steps: RouteStep[] = after.map(label => ({ label, status: before.includes(label) ? 'same' : 'added' }));
  before.forEach((label, index) => {
    if (!after.includes(label)) steps.splice(Math.min(index, steps.length), 0, { label, status: 'removed' });
  });
  return steps;
}

interface Context {
  checkout: Checkout;
  mounts: ReadonlyMap<string, string>;
  trees: readonly CallTree[];
  units: readonly ChangedUnit[];
}

function treeOf(context: Context, route: DeclaredRoute): RouteGuide['tree'] {
  const inside = context.units.filter(
    unit => unit.path === route.file && unit.line >= route.lines.start && unit.line <= route.lines.end
  );
  const ids = new Set(inside.map(unit => unit.id));
  return context.trees.find(tree => ids.has(tree.root))?.tree ?? null;
}

function fileRoutes(context: Context, file: string): RouteGuide[] {
  const { checkout } = context;
  const after = declaredRoutes(`head:${file}`, file, checkout.head(file));
  const before = declaredRoutes(`base:${file}`, file, checkout.before(file));
  const was = new Map(before.map(route => [identity(route), route]));
  const now = new Set(after.map(identity));
  const changedLines = checkout.changedLines(file);
  const guide = (route: DeclaredRoute, change: RouteGuide['change'], steps: RouteStep[]): RouteGuide => ({
    id: `${file}#${identity(route)}`,
    method: route.method,
    path: servedPath(context.mounts, route),
    operation: route.operation,
    change,
    file,
    lines: route.lines,
    steps,
    tree: change === 'removed' ? null : treeOf(context, route)
  });
  const kept = after.flatMap((route): RouteGuide[] => {
    const previous = was.get(identity(route));
    const steps = stepsOf(previous?.steps ?? route.steps, route.steps);
    if (!previous) return [guide(route, 'added', steps)];
    const differs = touches(changedLines, route.lines) || steps.some(step => step.status !== 'same');
    return differs ? [guide(route, 'changed', steps)] : [];
  });
  const gone = before
    .filter(route => !now.has(identity(route)))
    .map(route => guide(route, 'removed', stepsOf(route.steps, [])));
  return [...kept, ...gone];
}

export function routeGuides(context: Context, files: readonly string[]): RouteGuide[] {
  return files.filter(file => /\.[cm]?tsx?$/.test(file)).flatMap(file => fileRoutes(context, file));
}

export function declarationsOf(checkout: Checkout, project: Project): Map<string, DeclaredRoute> {
  const files = checkout.files.filter(
    file => file.startsWith(`${project.dir}/src/`) && /\/routes\/[^/]+\.ts$/.test(file)
  );
  const routes = files.flatMap(file => declaredRoutes(`head:${file}`, file, checkout.head(file)));
  return new Map(routes.filter(route => route.operation !== null).map(route => [route.operation ?? '', route]));
}
