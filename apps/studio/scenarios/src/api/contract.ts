import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ZodType } from 'zod';

const API_CONTRACTS = new URL('../../../api/contracts/', import.meta.url);
const SDK_VERSIONS = new URL('../../../sdk/src/versions/', import.meta.url);

export const OPERATION_VERSION_HEADER = 'Operation-Version';

interface OpenApiOperation {
  operationId?: string;
  'x-operation-version'?: number;
  'x-operation-versions'?: number[];
}

export interface Operation {
  id: string;
  method: string;
  template: string;
  /** The versions served; empty for a versionless operation. */
  versions: number[];
  pattern: RegExp;
  paramNames: string[];
}

export interface Matched {
  operation: Operation;
  params: Record<string, string>;
}

interface CompiledPath {
  pattern: RegExp;
  paramNames: string[];
}

function compile(template: string): CompiledPath {
  const paramNames: string[] = [];
  const source = template
    .replace(/[.*+?^$()|[\]\\]/gu, '\\$&')
    .replace(/\\?\{([^}]+)\\?\}/gu, (_match, name: string) => {
      paramNames.push(name);
      return '([^/]+)';
    });
  return { pattern: new RegExp(`^${source}$`, 'u'), paramNames };
}

interface OpenApiDocument {
  paths: Record<string, Record<string, OpenApiOperation>>;
}

function loadOperations(): Operation[] {
  const document: OpenApiDocument = JSON.parse(readFileSync(new URL('openapi.json', API_CONTRACTS), 'utf8'));
  const operations: Operation[] = [];
  for (const [template, methods] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (!operation.operationId) continue;
      const versions =
        operation['x-operation-versions'] ??
        (operation['x-operation-version'] ? [operation['x-operation-version']] : []);
      operations.push({
        id: operation.operationId,
        method: method.toUpperCase(),
        template,
        versions,
        ...compile(template)
      });
    }
  }
  return operations.sort((a, b) => a.paramNames.length - b.paramNames.length);
}

export const OPERATIONS = loadOperations();

export const OPERATION_MANIFEST = readFileSync(new URL('operations.json', API_CONTRACTS), 'utf8');

export function matchOperation(method: string, path: string): Matched | undefined {
  for (const operation of OPERATIONS) {
    if (operation.method !== method) continue;
    const match = operation.pattern.exec(path);
    if (!match) continue;
    const params = Object.fromEntries(
      operation.paramNames.map((name, index) => [name, decodeURIComponent(match[index + 1] ?? '')])
    );
    return { operation, params };
  }
  return undefined;
}

const schemas = new Map<string, Promise<ZodType | undefined>>();

/** The response schema for the operation's version, from the SDK's generated code; undefined for versionless ones. */
export function responseSchema(operationId: string, version: number): Promise<ZodType | undefined> {
  const key = `${operationId}-v${version}`;
  let schema = schemas.get(key);
  if (!schema) {
    const file = fileURLToPath(new URL(`${key}/zod.gen.ts`, SDK_VERSIONS));
    schema = import(file).then(
      // SAFETY: a generated zod.gen.ts exports only Zod schemas.
      (module: Record<string, ZodType>) => {
        const name = Object.keys(module).find(exported => exported.endsWith('ResponseSchema'));
        return name ? module[name] : undefined;
      },
      () => undefined
    );
    schemas.set(key, schema);
  }
  return schema;
}
