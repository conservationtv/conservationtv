import {
  compatibilityChanges,
  contractsOf,
  ReleaseDocumentSchema,
  type ReleaseDocument
} from '@conservationtv/versioned-api/contracts/compare';
import { z } from 'zod';
import { classify } from '../classify.ts';
import type { Change, OperationCall, OperationGuide, Usage } from '../guide.ts';
import { describe, locate, operationParts } from '../operation-docs.ts';
import { gitGrep } from '../workspace.ts';
import { touches, type Checkout } from './checkout.ts';
import { projectOf, workspaceDependencies, type Project } from './projects.ts';
import { enclosing, syntaxOf } from './syntax.ts';

const OperationManifestSchema = z.object({ operations: z.record(z.string(), z.array(z.int())).catch({}) });
type OperationManifest = z.output<typeof OperationManifestSchema>;

export interface Api {
  project: Project;
  document: string;
  ids: ReadonlySet<string>;
  changes: ReadonlyMap<string, Change>;
  clients: ReadonlySet<string>;
  previous: ReleaseDocument;
  current: ReleaseDocument;
}

function documentOf(text: string | null): ReleaseDocument {
  if (text === null) return {};
  return ReleaseDocumentSchema.parse(JSON.parse(text));
}

function manifestIds(text: string | null): string[] {
  if (text === null) return [];
  const manifest: OperationManifest = OperationManifestSchema.parse(JSON.parse(text));
  return Object.keys(manifest.operations);
}

function changesBetween(previous: ReleaseDocument, current: ReleaseDocument): Map<string, Change> {
  const before = contractsOf(previous);
  const changes = new Map<string, Change>();
  for (const key of contractsOf(current).keys()) if (!before.has(key)) changes.set(key, 'added');
  for (const change of compatibilityChanges(previous, current)) changes.set(change.operation, change.kind);
  return changes;
}

export function apisOf(checkout: Checkout, projects: readonly Project[]): Api[] {
  const changed = new Set(checkout.changed.map(file => file.path));
  return projects
    .filter(project => project.layout === 'api')
    .map(project => {
      const document = `${project.dir}/contracts/openapi.json`;
      const manifest = `${project.dir}/contracts/operations.json`;
      const differs = changed.has(document);
      const previous = differs ? documentOf(checkout.before(document)) : {};
      const current = differs ? documentOf(checkout.head(document)) : {};
      const generated = projects.filter(other => other.generatedFrom === project.dir).map(other => other.name);
      return {
        project,
        document,
        ids: new Set([...manifestIds(checkout.head(manifest)), ...manifestIds(checkout.before(manifest))]),
        changes: differs ? changesBetween(previous, current) : new Map<string, Change>(),
        clients: new Set([project.name, ...generated]),
        previous,
        current
      };
    });
}

export interface FoundCall {
  api: Api;
  operation: string;
  path: string;
  line: number;
}

const CALL = /([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\??\.v(\d+)\(/g;
const DESTRUCTURED = /\b(?:const|let)\s*\{([^}]+)\}\s*=\s*([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+)\s*;/g;
const BOUND = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+)\s*;/g;

function reachable(apis: readonly Api[], project: Project): Api[] {
  const names = new Set(apis.flatMap(api => [...api.clients]));
  const depended = new Set([project.name, ...workspaceDependencies(project.manifest, names)]);
  return apis.filter(api => [...api.clients].some(name => depended.has(name)));
}

function destructured(names: string, chain: string): [string, string][] {
  return names.split(',').flatMap((part): [string, string][] => {
    const [from = '', as = from] = part.trim().split(/\s*:\s*/);
    return from ? [[as, `${chain}.${from}`]] : [];
  });
}

function aliasesIn(text: string): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const [, names = '', chain = ''] of text.matchAll(DESTRUCTURED)) {
    for (const [as, bound] of destructured(names, chain)) aliases.set(as, bound);
  }
  for (const [, name = '', chain = ''] of text.matchAll(BOUND)) aliases.set(name, chain);
  return aliases;
}

function operationIn(chain: string, api: Api): string | null {
  const parts = chain.replace(/\?/g, '').split('.').filter(Boolean);
  for (let from = 0; from < parts.length; from += 1) {
    const id = parts.slice(from).join('.');
    if (api.ids.has(id)) return id;
  }
  return null;
}

function expanded(asked: string, aliases: ReadonlyMap<string, string>): string {
  const [first = '', ...rest] = asked.split('.');
  return [aliases.get(first.replace('?', '')) ?? first, ...rest].join('.');
}

function callsIn(file: string, text: string, apis: readonly Api[]): FoundCall[] {
  const aliases = aliasesIn(text);
  return text.split('\n').flatMap((line, index) =>
    [...line.matchAll(CALL)].flatMap((match): FoundCall[] => {
      const chain = expanded(match[1] ?? '', aliases);
      for (const api of apis) {
        const id = operationIn(chain, api);
        if (id) return [{ api, operation: `${id}@${match[2]}`, path: file, line: index + 1 }];
      }
      return [];
    })
  );
}

export function operationCalls(checkout: Checkout, projects: readonly Project[], apis: readonly Api[]): FoundCall[] {
  const files = gitGrep(checkout.root, ['-l', '-E', '\\.v[0-9]+\\(', '--', '*.ts', '*.tsx']);
  return files
    .filter(file => file && classify(file, null).category === 'source')
    .flatMap(file => callsIn(file, checkout.head(file) ?? '', reachable(apis, projectOf(projects, file))));
}

export function asOperationCall(call: FoundCall): OperationCall {
  return {
    page: call.api.project.id,
    operation: call.operation,
    line: call.line,
    changed: call.api.changes.has(call.operation)
  };
}

function callLines(text: string, line: number): string {
  const lines = text.split('\n');
  let depth = 0;
  let end = line;
  for (let index = line - 1; index < Math.min(lines.length, line + 7); index += 1) {
    const current = lines[index] ?? '';
    depth += (current.match(/[([{]/g) ?? []).length - (current.match(/[)\]}]/g) ?? []).length;
    end = index + 1;
    if (depth <= 0) break;
  }
  const taken = lines.slice(line - 1, end);
  const indent = Math.min(...taken.filter(each => each.trim()).map(each => each.match(/^\s*/)?.[0].length ?? 0));
  return taken.map(each => each.slice(indent)).join('\n');
}

/** A place in the workspace's code, as a use of something: the function around it, and its lines as written. */
export function usageAt(checkout: Checkout, projects: readonly Project[], path: string, line: number): Usage {
  const text = checkout.head(path) ?? '';
  const tree = syntaxOf(`head:${path}`, path, text);
  return {
    page: projectOf(projects, path).id,
    path,
    line,
    within: tree ? enclosing(tree, line) : null,
    new: touches(checkout.changedLines(path), { start: line, end: line }),
    text: callLines(text, line)
  };
}

function program(api: Api): string[] {
  // The studio API's commands are the CLI's top level; any other API's are under its app's name (apps/cli).
  const app = api.project.dir.split('/')[1] ?? '';
  return app === 'studio' ? ['ctv'] : ['ctv', app];
}

function releaseOf(snapshots: readonly [string, ReleaseDocument][], key: string): string | null {
  return snapshots.find(([, document]) => locate([document], key) !== undefined)?.[0] ?? null;
}

function snapshotsOf(checkout: Checkout, api: Api): [string, ReleaseDocument][] {
  const folder = `${api.project.dir}/contracts/snapshots/`;
  return checkout.files
    .filter(file => file.startsWith(folder) && file.endsWith('.json'))
    .toSorted((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map(file => [file.slice(folder.length, -'.json'.length), documentOf(checkout.head(file))]);
}

/** What the routes stage knows of an operation: the route serving it, if its code changed, and where it is declared. */
export interface Served {
  route: string | null;
  declared: OperationGuide['declared'];
}

interface Context {
  checkout: Checkout;
  projects: readonly Project[];
  api: Api;
  calls: readonly FoundCall[];
  served(operation: string): Served;
}

function guideOf(context: Context, key: string, change: Change, releases: readonly [string, ReleaseDocument][]) {
  const { api, checkout, projects } = context;
  const [id, version] = operationParts(key);
  const before = locate([api.previous], key);
  const after = locate([api.current], key);
  const located = after ?? before;
  const uses = context.calls.filter(call => call.api === api && call.operation === key);
  const guide: OperationGuide = {
    key,
    id,
    version,
    change,
    method: located?.method ?? '',
    path: located?.path ?? '',
    summary: located?.operation.summary ?? null,
    released: releaseOf(releases, key),
    before: before ? describe(before) : null,
    after: after ? describe(after) : null,
    sdk: `${id}.v${version}`,
    cli: [...program(api), ...id.split('.'), `v${version}`],
    ...context.served(key),
    usedBy: uses.map(call => usageAt(checkout, projects, call.path, call.line))
  };
  return guide;
}

const changeOrder = { added: 0, changed: 1, removed: 2 } satisfies Record<Change, number>;

/** An API's changed operations: by the resource they are of, then new before changed before retired. */
export function operationGuides(context: Context): OperationGuide[] {
  const releases = snapshotsOf(context.checkout, context.api);
  return [...context.api.changes]
    .map(([key, change]) => guideOf(context, key, change, releases))
    .toSorted((a, b) => {
      const [resourceA, resourceB] = [a.path, b.path].map(path => path.split('/').slice(0, 4).join('/'));
      return (
        resourceA.localeCompare(resourceB) ||
        changeOrder[a.change] - changeOrder[b.change] ||
        a.path.localeCompare(b.path) ||
        a.key.localeCompare(b.key)
      );
    });
}
