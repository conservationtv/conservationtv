import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { definePluginConfig, type DefinePlugin, type Plugin } from '@hey-api/openapi-ts';
import { z } from 'zod';
import { operationParams, type ParamField } from './operation-params.js';

/**
 * Responses an SDK also parses as input, by operationId: the Zod schema of each property of the response, as the
 * service parses it. A response's schema is its output side, where a property with a `.default()` is required and
 * says nothing of the default, so JSON written by hand without it wouldn't parse in Rust as it does with Zod.
 */
type ReadAsInput = Record<string, Record<string, z.ZodType>>;

/**
 * The same, already as JSON Schemas of the input side, by operationId: a property with a default says it (`default`).
 * For an API whose schemas aren't Zod, such as the Rust agent's, which writes them beside its bundle.
 */
type InputSchemas = Record<string, Record<string, unknown>>;

interface RustManifestUserOptions {
  name: 'rust-manifest';
  /** Where to write this job's manifest. */
  file: string;
  /** The generation source this job is for: `current`, or a frozen contract's `<operationId>-vN`. */
  source: string;
  /** Responses this SDK also parses as input (see `ReadAsInput`): their Zod defaults are written into the manifest. */
  inputs?: ReadAsInput;
  /** The same as input JSON Schemas (see `InputSchemas`), instead of Zod. */
  inputSchemas?: InputSchemas;
}
interface RustManifestOptions {
  name: 'rust-manifest';
  file: string;
  source: string;
  inputs?: ReadAsInput;
  inputSchemas?: InputSchemas;
}
type UserConfig = RustManifestUserOptions & Plugin.Hooks & Plugin.UserExports;
type Config = RustManifestOptions & Plugin.Hooks & Plugin.Exports;
type RustManifestPlugin = DefinePlugin<UserConfig, Config>;

const OperationVersionSchema = z.int().positive();
type OperationVersion = z.output<typeof OperationVersionSchema>;

/** One operation as the Rust generator renders it: its route, and the flat Params every SDK generator shares. */
export interface ManifestOperation {
  operationId: string;
  version?: OperationVersion;
  method: string;
  path: string;
  /** The Params name base, like `GrantExchange`, before any version suffix. */
  base: string;
  description: string;
  fields: ManifestField[];
}

/** One flat Params member: where it goes on the wire, and the flat name every SDK generator gives it. */
export interface ManifestField extends Omit<ParamField, 'schema'> {
  name: string;
}

/** A job's operations and the document they were read from, which the Rust generator takes its schemas from. */
export interface Manifest {
  source: string;
  operations: ManifestOperation[];
  document: unknown;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `schema`, through any local `$ref`s, within `root`. */
function resolve(root: Json, schema: Json): Json {
  const seen = new Set<string>();
  let current = schema;
  while (typeof current.$ref === 'string' && current.$ref.startsWith('#') && !seen.has(current.$ref)) {
    seen.add(current.$ref);
    const target = current.$ref
      .slice(1)
      .split('/')
      .filter(Boolean)
      .map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))
      .reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), root);
    if (!isObject(target)) break;
    current = target;
  }
  return current;
}

/** A union's branches other than `null`. */
function branches(schema: Json): Json[] {
  return [schema.anyOf, schema.oneOf]
    .flatMap(list => (Array.isArray(list) ? list : []))
    .filter(isObject)
    .filter(branch => branch.type !== 'null');
}

/** The string literals an object schema's properties are, as `key=value`: how a discriminated union's branch is told. */
function literals(root: Json, schema: Json): Set<string> {
  const properties = resolve(root, schema).properties;
  if (!isObject(properties)) return new Set();
  return new Set(
    Object.entries(properties).flatMap(([key, property]) => {
      if (!isObject(property)) return [];
      const single = Array.isArray(property.enum) && property.enum.length === 1 ? property.enum[0] : undefined;
      const value = property.const ?? single;
      return typeof value === 'string' ? [`${key}=${value}`] : [];
    })
  );
}

/**
 * Writes the defaults of `input` (a Zod input JSON Schema, within `inputRoot`) into `target` (a schema of the document
 * `root`, changed in place), matching them up by property, item, map value and, in a union, by the branch with the same
 * tag. A property given a default isn't required: typify then fills it in when it's left out, and still writes it.
 */
function writeDefaults(root: Json, target: unknown, inputRoot: Json, input: unknown, seen: WeakMap<Json, WeakSet<Json>>) {
  if (!isObject(target) || !isObject(input)) return;
  const schema = resolve(root, target);
  const from = resolve(inputRoot, input);
  const visited = seen.get(schema) ?? new WeakSet<Json>();
  if (visited.has(from)) return;
  visited.add(from);
  seen.set(schema, visited);

  const own = branches(schema);
  const theirs = branches(from);
  if (own.length > 0 || theirs.length > 0) {
    const ours = own.length > 0 ? own : [schema];
    const inputs = theirs.length > 0 ? theirs : [from];
    if (ours.length === 1 && inputs.length === 1) {
      if (ours[0] !== schema || inputs[0] !== from) writeDefaults(root, ours[0], inputRoot, inputs[0], seen);
    } else {
      for (const branch of inputs) {
        const tags = literals(inputRoot, branch);
        const matched = ours.filter(candidate => [...literals(root, candidate)].some(tag => tags.has(tag)));
        if (matched.length === 1) writeDefaults(root, matched[0], inputRoot, branch, seen);
      }
    }
    if (ours[0] !== schema || inputs[0] !== from) return;
  }

  const properties = schema.properties;
  const inputProperties = from.properties;
  if (isObject(properties) && isObject(inputProperties)) {
    for (const [key, inputProperty] of Object.entries(inputProperties)) {
      const property = properties[key];
      if (!isObject(property) || !isObject(inputProperty)) continue;
      if ('default' in inputProperty && !('default' in property)) {
        property.default = inputProperty.default;
        if (Array.isArray(schema.required)) schema.required = schema.required.filter(name => name !== key);
      }
      writeDefaults(root, property, inputRoot, inputProperty, seen);
    }
  }
  writeDefaults(root, schema.items, inputRoot, from.items, seen);
  writeDefaults(root, schema.additionalProperties, inputRoot, from.additionalProperties, seen);
}

/** The lowest 2xx response's JSON schema, as the Rust generator takes it. */
function successSchema(document: Json, path: string, method: string): Json | undefined {
  const item = isObject(document.paths) ? document.paths[path] : undefined;
  const operation = isObject(item) ? resolve(document, item)[method] : undefined;
  if (!isObject(operation) || !isObject(operation.responses)) return undefined;
  const status = Object.keys(operation.responses)
    .filter(code => code.startsWith('2'))
    .sort()[0];
  const response = status === undefined ? undefined : operation.responses[status];
  if (!isObject(response) || !isObject(response.content)) return undefined;
  const json = response.content['application/json'];
  return isObject(json) && isObject(json.schema) ? json.schema : undefined;
}

/**
 * Writes what the Rust SDK generator (`packages/versioned-api/rust/codegen`) needs of one generation job. The names
 * and flat fields come from the same `operationParams` the TypeScript SDK and CLI use, so the SDKs
 * cannot drift apart on them; the Rust side only renders. Tested with Hey API 0.99.0.
 */
export const rustManifest = definePluginConfig<RustManifestPlugin['Types']>({
  name: 'rust-manifest',
  config: { file: '', source: '' },
  handler({ plugin }) {
    const { file, source, inputs = {}, inputSchemas = {} } = plugin.config;
    if (!file || !source) throw new Error('rust-manifest requires file and source');
    // Request bodies are already their input side (a defaulted property is optional, with its `default`); responses
    // are their output side, and those read as input are given their defaults here.
    const document = structuredClone(plugin.context.spec) as unknown as Json;
    const operations: ManifestOperation[] = [];
    plugin.forEach('operation', ({ operation }) => {
      const { id, base, fields } = operationParams(operation);
      const description = [...new Set([operation.summary, operation.description].filter(Boolean))].join('\n\n');
      const read = inputs[id];
      const input = read
        ? (z.toJSONSchema(z.object(read).partial(), { io: 'input', unrepresentable: 'any' }) as Json)
        : inputSchemas[id];
      if (input) {
        const success = successSchema(document, operation.path, operation.method);
        if (!success) throw new Error(`rust-manifest: ${id} has no JSON response to read as input`);
        writeDefaults(document, success, input, input, new WeakMap());
      }
      operations.push({
        operationId: id,
        version: OperationVersionSchema.safeParse(operation['x-operation-version']).data,
        method: operation.method,
        path: operation.path,
        base,
        description,
        fields: fields.map(({ key, location, required, description, whole, name }) => ({
          key,
          location,
          required,
          description,
          whole,
          name
        }))
      });
    });
    const manifest: Manifest = { source, operations, document };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  }
});
