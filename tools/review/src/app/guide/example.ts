import type { OperationGuide } from '@conservationtv/runner/guide';
import type { OperationDoc, SchemaNode } from '@conservationtv/runner/operation-docs';
import { z } from 'zod';

// An operation as someone calls it: the SDK call and the CLI command a client would write, and what comes back, each
// filled in with values made from the operation's own schemas. The values are placeholders that say what goes there
// (`'<uuid>'`, the first of an enum's values), never invented data: the same contract always reads the same way.

type Json = z.output<ReturnType<typeof z.json>>;

const TextSchema = z.string();
type Text = z.output<typeof TextSchema>;
const FieldsSchema = z.record(z.string(), z.json());
type Fields = z.output<typeof FieldsSchema>;

/** A value as text, when it is a string. */
function textIn(value: Json): Text | null {
  return TextSchema.safeParse(value).data ?? null;
}

/** A value's fields, when it is an object. */
function fieldsIn(value: Json): Fields | null {
  return FieldsSchema.safeParse(value).data ?? null;
}

/** How deep an example follows objects into each other before it writes an empty one. */
const MAX_DEPTH = 5;

const formats = new Map<string, string>([
  ['uuid', '<uuid>'],
  ['date-time', '<date-time>'],
  ['date', '<date>'],
  ['uri', '<url>'],
  ['url', '<url>'],
  ['email', '<email>']
]);

/** The variants a value may be, without `null`. */
function variantsOf(node: SchemaNode): SchemaNode[] {
  return (node.oneOf ?? node.anyOf ?? []).filter(variant => variant.type !== 'null');
}

/** A value's type, when it is one of several: the first that isn't `null`. */
function typeOf(node: SchemaNode): string | undefined {
  return [node.type ?? []].flat().find(type => type !== 'null');
}

/** A plain value of a type: a placeholder for a string, the least a number may be, `true`. */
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

/** What a schema says a value is outright: its constant, or the first of its enum; undefined when it says neither. */
function stated(node: SchemaNode): Json | undefined {
  if (node.const !== undefined) return node.const;
  return node.enum?.length ? (node.enum[0] ?? null) : undefined;
}

/** A map's value schema: what every key of an object without fields of its own holds. */
function mapValue(node: SchemaNode): SchemaNode | undefined {
  const each = node.additionalProperties;
  return each !== undefined && each !== true && each !== false ? each : undefined;
}

/** A value made of others: the first of its variants, a list of one item, an object's fields; undefined for a plain one. */
function composed(node: SchemaNode, depth: number): Json | undefined {
  // The first variant stands for all of them; an array, an object and a map each show one of what they hold.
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

/** What a field may be instead of what the example shows, said after it: an enum's other values, other shapes. */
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

/** A value as TypeScript writes it, on one line: single quotes, bare keys. */
function inline(value: Json): string {
  const text = textIn(value);
  if (text !== null) return `'${text.replace(/'/g, "\\'")}'`;
  if (Array.isArray(value)) return `[${value.map(inline).join(', ')}]`;
  const fields = fieldsIn(value);
  if (!fields) return JSON.stringify(value);
  const written = Object.entries(fields).map(([key, field]) => `${key}: ${inline(field)}`);
  return written.length ? `{ ${written.join(', ')} }` : '{}';
}

/** The widest a value is written on one line before it is broken over several. */
const INLINE_WIDTH = 64;

/** A value as TypeScript writes it: on one line when it fits, else a field or item to a line. */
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

/** One thing a call is given: its name, its schema, and whether it may be left out. */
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

/** What is said after an argument: that it may be left out, and what else it may be. */
function remark(argument: Argument): string {
  const notes = [argument.required ? null : 'optional', alternatives(argument.schema)].filter(note => note !== null);
  return notes.length ? ` // ${notes.join(', ')}` : '';
}

/** The SDK call for an operation: `await client.<id>.v<n>({ … })`, an argument to a line. */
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

/** `cooldownSeconds` as the CLI's flag for it, `--cooldown-seconds`. */
function flag(name: string): string {
  return `--${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;
}

/** A value as the shell is given it: a switch for `true`, a word, or JSON in quotes. */
function shellValue(value: Json): string {
  if (value === true) return '';
  if (Array.isArray(value) || fieldsIn(value)) return ` '${JSON.stringify(value)}'`;
  const text = String(value);
  return /^[\w.:/@-]+$/.test(text) ? ` ${text}` : ` '${text}'`;
}

/** The CLI command for an operation: its required flags a line each, and the optional ones named after. */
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
