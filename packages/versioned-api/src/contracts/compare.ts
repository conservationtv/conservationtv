import { z } from 'zod';

// The contract comparison the release and PR checks share. Pure, so it also runs where there is no filesystem or Git:
// the PR review tool compares a pull request's contracts with it in a Worker.

type Json = z.output<ReturnType<typeof z.json>>;
export const ReleaseDocumentSchema = z.record(z.string(), z.json());
export type ReleaseDocument = z.output<typeof ReleaseDocumentSchema>;
const object = (value: Json | undefined): ReleaseDocument => ReleaseDocumentSchema.safeParse(value).data ?? {};
const methods = new Set(['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace']);
const prose = new Set([
  'description',
  'summary',
  'tags',
  'example',
  'examples',
  'externalDocs',
  'x-operation-versions',
  'x-permissions'
]);
const maps = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'responses',
  'headers',
  'content',
  'encoding',
  'links',
  'securitySchemes',
  'callbacks',
  'dependentSchemas',
  'mapping',
  'security'
]);
const literals = new Set(['const', 'enum', 'default']);
/**
 * Keywords whose list is a set: the order its members are written in means nothing on the wire, and follows the order
 * TypeScript happened to meet their types in, which an unrelated change elsewhere in the program can alter.
 */
const sets = new Set(['enum', 'required']);

/** A set's members in one order, whatever order they were written in. */
function ordered(members: Json[]): Json[] {
  const keyed = members.map(member => [JSON.stringify(member), member] as const);
  return keyed.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, member]) => member);
}

/**
 * `value` with its members in one order when it is the list of a set keyword of a schema, rather than a property or
 * literal data of that name; otherwise as it is.
 */
function unordered(key: string, value: Json, state: CanonicalState): Json {
  const set = !state.mapKeys && !state.literal && sets.has(key) && Array.isArray(value);
  return set ? ordered(value) : value;
}

interface CanonicalState {
  references: Set<string>;
  mapKeys: boolean;
  literal: boolean;
}
interface Resolved {
  value: ReleaseDocument;
  state: CanonicalState;
  terminal: boolean;
}

/** Resolve schema references without confusing property names or literal data with OpenAPI keywords. */
class ContractCanonicalizer {
  // A plain field, not a parameter property: the runner imports this file as Node runs it, with its types stripped.
  private readonly document: ReleaseDocument;

  constructor(document: ReleaseDocument) {
    this.document = document;
  }

  private resolve(value: ReleaseDocument, state: CanonicalState): Resolved {
    // References inside maps or literal data are ordinary property values. Cycles retain a stable reference marker.
    const parsed = z.string().safeParse(value.$ref);
    if (!parsed.success || state.mapKeys || state.literal) return { value, state, terminal: false };
    const ref = parsed.data;
    if (!ref.startsWith('#/')) throw new Error(`Release contracts require local references: ${ref}`);
    if (state.references.has(ref)) return { value: { $ref: ref }, state, terminal: true };
    const target = ref
      .slice(2)
      .split('/')
      .reduce<Json | undefined>(
        (node, part) => object(node)[part.replace(/~1/g, '/').replace(/~0/g, '~')],
        this.document
      );
    if (target === undefined) throw new Error(`Unresolved reference: ${ref}`);
    const { $ref: _, ...siblings } = value;
    const next = { ...state, references: new Set([...state.references, ref]) };
    const booleanSchema = z.boolean().safeParse(target);
    if (booleanSchema.success)
      return { value: { allOf: [booleanSchema.data, siblings] }, state: next, terminal: false };
    return this.resolve({ ...object(target), ...siblings }, next);
  }

  canonical(value: Json, state: CanonicalState): Json {
    // Walk validated JSON, resolving references and sorting object keys; retain names inside schema maps and literals.
    if (Array.isArray(value)) return value.map(item => this.canonical(item, state));
    const parsed = ReleaseDocumentSchema.safeParse(value);
    if (!parsed.success) return value;
    const resolved = this.resolve(parsed.data, state);
    if (resolved.terminal) return resolved.value;
    return Object.fromEntries(
      Object.entries(resolved.value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .filter(([key]) => state.mapKeys || state.literal || !prose.has(key))
        .map(([key, value]) => [
          key,
          this.canonical(unordered(key, value, state), {
            references: resolved.state.references,
            mapKeys: !state.mapKeys && maps.has(key),
            literal: state.literal || (!state.mapKeys && literals.has(key))
          })
        ])
    );
  }
}

function pathParameters(item: Json): Json {
  return object(item).parameters ?? [];
}

/** Extract frozen operations from one standalone document. */
function documentContracts(document: ReleaseDocument): Map<string, string> {
  const canonicalizer = new ContractCanonicalizer(document);
  const contracts = new Map<string, string>();
  const security = document.security ?? [];
  const servers = document.servers ?? [];
  const securitySchemes = object(document.components).securitySchemes ?? {};
  for (const [path, item] of Object.entries(object(document.paths))) {
    // Only HTTP operations with an explicit version are frozen; path-level settings remain part of each contract.
    for (const [method, entry] of Object.entries(object(item))) {
      // Freeze only versioned methods, including inherited settings and referenced schemas.
      if (!methods.has(method)) continue;
      const operation = object(entry);
      if (!z.number().int().positive().safeParse(operation['x-operation-version']).success) continue;
      const id = `${operation.operationId}@${operation['x-operation-version']}`;
      const contract = canonicalizer.canonical(
        {
          path,
          method,
          operation,
          parameters: pathParameters(item),
          security,
          servers,
          pathServers: object(item).servers ?? [],
          securitySchemes
        },
        { references: new Set(), mapKeys: false, literal: false }
      );
      if (contracts.has(id)) throw new Error(`Duplicate contract: ${id}`);
      contracts.set(id, JSON.stringify(contract));
    }
  }
  return contracts;
}

/** Strict equality: prose may evolve, but inputs, outputs, security and wire location may not. */
export function contractsOf(bundle: ReleaseDocument): Map<string, string> {
  const documents = Array.isArray(bundle['x-operation-contracts']) ? bundle['x-operation-contracts'] : [bundle];
  const contracts = new Map<string, string>();
  for (const document of documents) {
    for (const [id, contract] of documentContracts(object(document))) {
      if (contracts.has(id)) throw new Error(`Duplicate contract: ${id}`);
      contracts.set(id, contract);
    }
  }
  return contracts;
}

export interface CompatibilityChange {
  operation: string;
  kind: 'changed' | 'removed';
}

/** Conservative contract comparison: new versions are fine; changed or removed old versions need attention. */
export function compatibilityChanges(previous: ReleaseDocument, current: ReleaseDocument): CompatibilityChange[] {
  const next = contractsOf(current);
  const changes: CompatibilityChange[] = [];
  for (const [operation, contract] of contractsOf(previous)) {
    if (!next.has(operation)) changes.push({ operation, kind: 'removed' });
    else if (next.get(operation) !== contract) changes.push({ operation, kind: 'changed' });
  }
  return changes;
}

export interface ContractChanges {
  added: string[];
  changed: string[];
  removed: string[];
}

/** Every operation version added, changed or removed from one bundle to the next, for release notes and versioning. */
export function contractChanges(previous: ReleaseDocument | undefined, current: ReleaseDocument): ContractChanges {
  const before = previous ? contractsOf(previous) : new Map<string, string>();
  const after = contractsOf(current);
  return {
    added: [...after.keys()].filter(operation => !before.has(operation)),
    changed: [...after]
      .filter(([operation, contract]) => before.has(operation) && before.get(operation) !== contract)
      .map(([operation]) => operation),
    removed: [...before.keys()].filter(operation => !after.has(operation))
  };
}
