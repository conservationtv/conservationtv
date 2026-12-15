import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { definePluginConfig, type DefinePlugin, type Plugin } from '@hey-api/openapi-ts';
import { z } from 'zod';
import type { Json } from '../server/json.js';
import { operationParams, type ParamField } from './operation-params.js';

/**
 * Responses an SDK also parses as input, by operationId: the Zod schema of each property of the response, as the
 * service parses it. A response's schema is its output side, where a property with a `.default()` is required and
 * says nothing of the default, so JSON written by hand without it wouldn't parse in Rust as it does with Zod.
 */
type ReadAsInput = Record<string, Record<string, z.ZodType>>;

const JsonObjectSchema = z.record(z.string(), z.json());
type JsonObject = z.output<typeof JsonObjectSchema>;

/**
 * The same, already as JSON Schemas of the input side, by operationId: a property with a default says it (`default`).
 * For an API whose schemas aren't Zod, such as the Rust agent's, which writes them beside its bundle.
 */
export const InputSchemasSchema = z.record(z.string(), JsonObjectSchema);
export type InputSchemas = z.output<typeof InputSchemasSchema>;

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
  document: JsonObject;
}

// Only values that have passed JsonObjectSchema reach the walker. Arrays and scalars cannot hold schema fields.
function isObject(value: Json | undefined): value is JsonObject {
  return value instanceof Object && !Array.isArray(value);
}

const TextSchema = z.string();
type Text = z.output<typeof TextSchema>;

/** Follow local JSON pointers, stopping at external references, missing members or a cycle. */
function resolve(root: JsonObject, schema: JsonObject): JsonObject {
  const seen = new Set<Text>();
  let current = schema;
  for (;;) {
    // A reference can point to another reference. Keep the last valid node if a hop cannot be followed.
    const { data: ref } = TextSchema.safeParse(current.$ref);
    if (!ref?.startsWith('#') || seen.has(ref)) return current;
    seen.add(ref);
    const target = ref
      .slice(1)
      .split('/')
      .filter(Boolean)
      .map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))
      .reduce<Json | undefined>((node, key) => (isObject(node) ? node[key] : undefined), root);
    if (!isObject(target)) return current;
    current = target;
  }
}

/** The non-null branches of a union, or just the schema itself when there is no union. */
function branches(schema: JsonObject): JsonObject[] {
  const members = [schema.anyOf, schema.oneOf]
    .flatMap(list => (Array.isArray(list) ? list : []))
    .filter(isObject)
    .filter(branch => branch.type !== 'null');
  return members.length ? members : [schema];
}

/** A singleton enum is a discriminator just like a string constant. */
function literal(property: JsonObject): string | undefined {
  const single = Array.isArray(property.enum) && property.enum.length === 1 ? property.enum[0] : undefined;
  return TextSchema.safeParse(property.const ?? single).data;
}

/** Identify a branch by its string literals so union order can differ between input and response. */
function literals(root: JsonObject, schema: JsonObject): Set<string> {
  const properties = resolve(root, schema).properties;
  const tags = new Set<string>();
  if (!isObject(properties)) return tags;
  for (const [key, property] of Object.entries(properties)) {
    if (!isObject(property)) continue;
    const value = literal(property);
    if (value !== undefined) tags.add(`${key}=${value}`);
  }
  return tags;
}

type Visit = (target: Json | undefined, input: Json | undefined) => void;

/** Copy only missing defaults. A defaulted property may be omitted on input, but typify still writes its value. */
function copyDefault(schema: JsonObject, key: string, property: JsonObject, input: JsonObject) {
  if (!('default' in input) || 'default' in property) return;
  property.default = input.default;
  if (Array.isArray(schema.required)) schema.required = schema.required.filter(name => name !== key);
}

/** Recurse only through properties present on both sides. Leave unrelated response fields unchanged. */
function visitProperties(schema: JsonObject, from: JsonObject, visit: Visit) {
  const properties = schema.properties;
  if (!isObject(properties) || !isObject(from.properties)) return;
  for (const [key, input] of Object.entries(from.properties)) {
    const property = properties[key];
    if (!isObject(property) || !isObject(input)) continue;
    copyDefault(schema, key, property, input);
    visit(property, input);
  }
}

/** Match the input schema to the response in place. Remember pairs of resolved schemas to stop recursive references. */
function writeDefaults(root: JsonObject, target: JsonObject, inputRoot: JsonObject) {
  const seen = new WeakMap<JsonObject, WeakSet<JsonObject>>();

  // A nullable wrapper can have one concrete member. For larger unions only a unique discriminator match is safe.
  function visitUnion(ours: JsonObject[], inputs: JsonObject[]) {
    if (ours.length === 1 && inputs.length === 1) return visit(ours[0], inputs[0]);
    for (const branch of inputs) {
      const tags = literals(inputRoot, branch);
      const matched = ours.filter(candidate => [...literals(root, candidate)].some(tag => tags.has(tag)));
      if (matched.length === 1) visit(matched[0], branch);
    }
  }

  // Unwrap unions before descending into objects, arrays or maps. Boolean schemas have no defaults to copy.
  function visit(response: Json | undefined, input: Json | undefined): void {
    if (!isObject(response) || !isObject(input)) return;
    const schema = resolve(root, response);
    const from = resolve(inputRoot, input);
    const visited = seen.get(schema) ?? new WeakSet<JsonObject>();
    if (visited.has(from)) return;
    visited.add(from);
    seen.set(schema, visited);

    const ours = branches(schema);
    const inputs = branches(from);
    if (ours[0] !== schema || inputs[0] !== from) return visitUnion(ours, inputs);
    visitProperties(schema, from, visit);
    visit(schema.items, from.items);
    visit(schema.additionalProperties, from.additionalProperties);
  }

  visit(target, inputRoot);
}

/** The lowest 2xx response's JSON schema, as the Rust generator takes it. */
function successSchema(document: JsonObject, path: string, method: string): JsonObject | undefined {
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
    const document = JsonObjectSchema.parse(plugin.context.spec);
    const operations: ManifestOperation[] = [];
    plugin.forEach('operation', ({ operation }) => {
      const { id, base, fields } = operationParams(operation);
      const description = [...new Set([operation.summary, operation.description].filter(Boolean))].join('\n\n');
      const read = inputs[id];
      const input = read
        ? JsonObjectSchema.parse(z.object(read).partial().toJSONSchema({ io: 'input', unrepresentable: 'any' }))
        : inputSchemas[id];
      if (input) {
        const success = successSchema(document, operation.path, operation.method);
        if (!success) throw new Error(`rust-manifest: ${id} has no JSON response to read as input`);
        writeDefaults(document, success, input);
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
