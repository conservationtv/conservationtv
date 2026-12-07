import type { OperationGuide } from '@conservationtv/runner/guide';
import type { OperationDoc, SchemaNode } from '@conservationtv/runner/operation-docs';
import { z } from 'zod';

type Json = z.output<ReturnType<typeof z.json>>;

const TextSchema = z.string();
type Text = z.output<typeof TextSchema>;
const FieldsSchema = z.record(z.string(), z.json());
type Fields = z.output<typeof FieldsSchema>;

function textIn(value: Json): Text | null {
  return TextSchema.safeParse(value).data ?? null;
}

/** A value's fields, when it is an object. */
function fieldsIn(value: Json): Fields | null {
  return FieldsSchema.safeParse(value).data ?? null;
}

const MAX_DEPTH = 5;

const formats = new Map<string, string>([
  ['uuid', '<uuid>'],
  ['date-time', '<date-time>'],
  ['date', '<date>'],
  ['uri', '<url>'],
  ['url', '<url>'],
  ['email', '<email>']
]);

function variantsOf(node: SchemaNode): SchemaNode[] {
  return (node.oneOf ?? node.anyOf ?? []).filter(variant => variant.type !== 'null');
}

function typeOf(node: SchemaNode): string | undefined {
  return [node.type ?? []].flat().find(type => type !== 'null');
}

function plain(node: SchemaNode): Json {
  const type = typeOf(node);
  if (type === 'string') return formats.get(node.format ?? '') ?? '…';
  if (type === 'integer' || type === 'number') return node.minimum ?? 0;
  if (type === 'boolean') return true;
  return null;
}

/** An object's fields, each with a value of its own. */
function objectOf(node: SchemaNode, depth: number): Json {
  const fields = Object.entries(node.properties ?? {});
  return Object.fromEntries(fields.map(([name, field]) => [name, exampleOf(field, depth + 1)]));
}

function stated(node: SchemaNode): Json | undefined {
  if (node.const !== undefined) return node.const;
  return node.enum?.length ? (node.enum[0] ?? null) : undefined;
}

function mapValue(node: SchemaNode): SchemaNode | undefined {
  const each = node.additionalProperties;
  return each !== undefined && each !== true && each !== false ? each : undefined;
}

function composed(node: SchemaNode, depth: number): Json | undefined {
  const [variant] = variantsOf(node);
  if (variant) return exampleOf(variant, depth);
  if (node.items) return [exampleOf(node.items, depth + 1)];
  if (node.properties) return objectOf(node, depth);
  const each = mapValue(node);
  if (each) return { '<key>': exampleOf(each, depth + 1) };
  return typeOf(node) === 'object' ? {} : undefined;
}

/** A value a schema allows: what it says outright (a constant, an enum's first), else one of the kind it is. */
export function exampleOf(node: SchemaNode | null | undefined, depth = 0): Json {
  if (!node || node['x-recursive'] || depth > MAX_DEPTH) return null;
  const said = stated(node);
  if (said !== undefined) return said;
  const made = composed(node, depth);
  return made === undefined ? plain(node) : made;
}

function alternatives(node: SchemaNode | null | undefined): string | null {
  if (!node) return null;
  if (node.enum && node.enum.length > 1) {
    const others = node.enum.slice(1).map(value => JSON.stringify(value).replace(/"/g, "'"));
    return `or ${others.join(' | ')}`;
  }
  const variants = variantsOf(node);
  if (variants.length > 1) return `one of ${variants.length} shapes`;
  return (node.oneOf ?? node.anyOf ?? []).length > variants.length ? 'or null' : null;
}

function inline(value: Json): string {
  const text = textIn(value);
  if (text !== null) return `'${text.replace(/'/g, "\\'")}'`;
  if (Array.isArray(value)) return `[${value.map(inline).join(', ')}]`;
  const fields = fieldsIn(value);
  if (!fields) return JSON.stringify(value);
  const written = Object.entries(fields).map(([key, field]) => `${key}: ${inline(field)}`);
  return written.length ? `{ ${written.join(', ')} }` : '{}';
}

const INLINE_WIDTH = 64;

function literal(value: Json, indent: string): string {
  const flat = inline(value);
  if (flat.length <= INLINE_WIDTH) return flat;
  const inner = `${indent}  `;
  if (Array.isArray(value)) return `[\n${value.map(item => `${inner}${literal(item, inner)}`).join(',\n')}\n${indent}]`;
  const fields = fieldsIn(value);
  if (!fields) return flat;
  const written = Object.entries(fields).map(([key, field]) => `${inner}${key}: ${literal(field, inner)}`);
  return `{\n${written.join(',\n')}\n${indent}}`;
}

interface Argument {
  name: string;
  schema: SchemaNode | null;
  required: boolean;
}

/** What a call is given, as the SDK and CLI take it: the path and query parameters, then the body's own fields. */
export function argumentsOf(doc: OperationDoc): Argument[] {
  const parameters = doc.parameters
    .filter(parameter => parameter.in === 'path' || parameter.in === 'query')
    .map(({ name, schema, required }) => ({ name, schema, required }));
  const body = doc.requestBody?.schema;
  const [sent = body] = body ? variantsOf(body) : [];
  const needed = new Set(sent?.required ?? []);
  const fields = Object.entries(sent?.properties ?? {}).map(([name, schema]) => ({
    name,
    schema,
    required: needed.has(name)
  }));
  return [...parameters, ...fields];
}

function remark(argument: Argument): string {
  const notes = [argument.required ? null : 'optional', alternatives(argument.schema)].filter(note => note !== null);
  return notes.length ? ` // ${notes.join(', ')}` : '';
}

export function sdkCall(operation: Pick<OperationGuide, 'sdk'>, doc: OperationDoc): string {
  const given = argumentsOf(doc);
  const call = `await client.${operation.sdk}`;
  if (!given.length) return `${call}();\n`;
  const lines = given.map((argument, index) => {
    const comma = index < given.length - 1 ? ',' : '';
    return `  ${argument.name}: ${literal(exampleOf(argument.schema), '  ')}${comma}${remark(argument)}`;
  });
  return `${call}({\n${lines.join('\n')}\n});\n`;
}

function flag(name: string): string {
  return `--${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;
}

function shellValue(value: Json): string {
  if (value === true) return '';
  if (Array.isArray(value) || fieldsIn(value)) return ` '${JSON.stringify(value)}'`;
  const text = String(value);
  return /^[\w.:/@-]+$/.test(text) ? ` ${text}` : ` '${text}'`;
}

export function cliCall(operation: Pick<OperationGuide, 'cli'>, doc: OperationDoc): string {
  const given = argumentsOf(doc);
  const required = given.filter(argument => argument.required);
  const optional = given.filter(argument => !argument.required);
  const flags = required.map(argument => `  ${flag(argument.name)}${shellValue(exampleOf(argument.schema))}`);
  const command = [operation.cli.join(' '), ...flags].join(' \\\n');
  const others = optional.length ? `\n# optional: ${optional.map(argument => flag(argument.name)).join(' ')}` : '';
  return `${command}${others}\n`;
}

/** The response a call succeeds with: its status, and a body its schema allows, as JSON. */
export function answer(doc: OperationDoc): [status: string, body: string | null] | null {
  const success = doc.responses.find(response => response.status.startsWith('2'));
  if (!success) return null;
  return [success.status, success.schema ? `${JSON.stringify(exampleOf(success.schema), null, 2)}\n` : null];
}
