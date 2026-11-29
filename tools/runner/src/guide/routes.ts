import type { Node } from '@babel/types';
import type { CallTree, ChangedUnit, Lines } from '../calls.ts';
import type { RouteGuide, RouteStep } from '../guide.ts';
import { touches, type Checkout } from './checkout.ts';
import type { Project } from './projects.ts';
import { descendants, linesOf, stringOf, syntaxOf, textOf } from './syntax.ts';

// A page's routes stage: each Hono route the pull request adds, changes or takes away, read from the syntax of the
// files that declare them (`.post('/path', describeRoute({…}), requireDevice, validator(…), async c => {…})`): the
// operation it serves, what a request passes through before its handler, in order, at the merge base and the head,
// and the handler's diffed call tree.

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

/** A route as a file declares it. */
export interface DeclaredRoute {
  file: string;
  method: string;
  /** Its path as written, under wherever the file's routes are mounted. */
  local: string;
  /** `operationId@version`, when it describes itself as one. */
  operation: string | null;
  /** From its method call to the end of its handler. */
  lines: Lines;
  /** What a request passes through before the handler, as written. */
  steps: string[];
}

/** An object's property by name, when it is written plainly. */
function property(object: Node, name: string): Node | null {
  if (object.type !== 'ObjectExpression') return null;
  for (const each of object.properties) {
    if (each.type !== 'ObjectProperty') continue;
    const key = each.key.type === 'Identifier' ? each.key.name : stringOf(each.key);
    if (key === name) return each.value;
  }
  return null;
}

/** The version a route description spreads in, `...operationVersion(2)`; 1 when it spreads none. */
function versionIn(object: Node): number {
  if (object.type !== 'ObjectExpression') return 1;
  for (const each of object.properties) {
    // A spread of a call whose first argument is a number: `...operationVersion(2)`. The first such decides.
    const call = each.type === 'SpreadElement' ? each.argument : null;
    const first = call?.type === 'CallExpression' ? call.arguments[0] : null;
    if (first?.type === 'NumericLiteral') return first.value;
  }
  return 1;
}

/** The operation a `describeRoute({ operationId, ...operationVersion(n) })` argument names. */
function operationOf(argument: Node): string | null {
  if (argument.type !== 'CallExpression' || !argument.arguments[0]) return null;
  const id = stringOf(property(argument.arguments[0], 'operationId'));
  return id ? `${id}@${versionIn(argument.arguments[0])}` : null;
}

function isFunction(node: Node | undefined): boolean {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

/** An argument as a step: as written, on one line, and no longer than reads at a glance. */
function stepLabel(text: string, node: Node): string {
  const label = textOf(text, node).replace(/\s+/g, ' ');
  return label.length > 72 ? `${label.slice(0, 71)}…` : label;
}

/** The route a call declares, when it is `<router>.<method>('<path>', …)`. */
function routeOf(file: string, text: string, node: Node): DeclaredRoute | null {
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return null;
  const name = node.callee.property.type === 'Identifier' ? node.callee.property.name : '';
  const local = stringOf(node.arguments[0]);
  if (!METHODS.has(name) || local === null) return null;
  const rest = node.arguments.slice(1);
  const described = rest.map(operationOf).find(operation => operation !== null) ?? null;
  const steps = rest.filter((argument, index) => {
    // Everything between the path and the handler but the route's own description.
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

/** A router an app file imports: the name the file gives it, and the file it is. */
interface ImportedRouter {
  name: string;
  file: string;
}

/** The router a statement imports, when it is a default import of a relative module: `import cameras from './…'`. */
function importedRouter(node: Node, file: string): ImportedRouter | null {
  if (node.type !== 'ImportDeclaration') return null;
  const name = node.specifiers.find(each => each.type === 'ImportDefaultSpecifier')?.local.name;
  const from = new URL(node.source.value, `file:///${file}`).pathname.slice(1);
  return name && node.source.value.startsWith('.') ? { name, file: from } : null;
}

/** A router mounted by name: the name, and the path its routes are served under. */
interface Mount {
  router: string;
  prefix: string;
}

/** The mount a call makes, when it is `<app>.route('<prefix>', <router>)` with the router named. */
function mountIn(node: Node): Mount | null {
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return null;
  const named = node.callee.property;
  const [prefix, router] = node.arguments;
  if (named.type !== 'Identifier' || named.name !== 'route' || router?.type !== 'Identifier') return null;
  return { router: router.name, prefix: stringOf(prefix) ?? '' };
}

/** The mounts one app file makes: each router file it imports and mounts, with the path it is mounted under. */
function fileMounts(tree: Node, file: string): [string, string][] {
  const imported = new Map<string, string>();
  const mounts: [string, string][] = [];
  for (const node of descendants(tree)) {
    // In the file's own order: a call mounts a router only by a name imported above it.
    const router = importedRouter(node, file);
    if (router) imported.set(router.name, router.file);
    const mount = mountIn(node);
    const target = mount ? imported.get(mount.router) : undefined;
    if (mount && target) mounts.push([target, mount.prefix]);
  }
  return mounts;
}

/** Where each route file is mounted: `import cameras from './routes/cameras.ts'` and `.route('/cameras', cameras)`. */
export function mountsOf(checkout: Checkout, project: Project): Map<string, string> {
  const mounts = new Map<string, string>();
  for (const app of ['src/app.ts', 'src/api/app.ts', 'src/index.ts']) {
    // Each app file's default imports, by the name they are mounted under.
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

/** What tells one route of a file from another on both sides: its operation, else its method and path. */
function identity(route: DeclaredRoute): string {
  return route.operation ?? `${route.method} ${route.local}`;
}

/** A route's steps on both sides as one list: the head's in order, with those only the merge base had where they were. */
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

/** The diffed call tree of a route's handler: the one that starts at a changed unit inside the route's lines. */
function treeOf(context: Context, route: DeclaredRoute): RouteGuide['tree'] {
  const inside = context.units.filter(
    unit => unit.path === route.file && unit.line >= route.lines.start && unit.line <= route.lines.end
  );
  const ids = new Set(inside.map(unit => unit.id));
  return context.trees.find(tree => ids.has(tree.root))?.tree ?? null;
}

/** A route file's routes the pull request added, changed or took away. */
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
    // New when the merge base has no such route; changed when its lines or its steps are.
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

/** The changed routes of a page, file by file. */
export function routeGuides(context: Context, files: readonly string[]): RouteGuide[] {
  return files.filter(file => /\.[cm]?tsx?$/.test(file)).flatMap(file => fileRoutes(context, file));
}

/** Where every operation of a project is declared at the head, by `operationId@version`. */
export function declarationsOf(checkout: Checkout, project: Project): Map<string, DeclaredRoute> {
  const files = checkout.files.filter(
    file => file.startsWith(`${project.dir}/src/`) && /\/routes\/[^/]+\.ts$/.test(file)
  );
  const routes = files.flatMap(file => declaredRoutes(`head:${file}`, file, checkout.head(file)));
  return new Map(routes.filter(route => route.operation !== null).map(route => [route.operation ?? '', route]));
}
