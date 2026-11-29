import {
  contractsOf,
  ReleaseDocumentSchema,
  type ReleaseDocument
} from '@conservationtv/versioned-api/contracts/compare';
import { z } from 'zod';

// One operation version as API documentation: every reference resolved, descriptions kept. Built from an API document
// wherever one can be read (the guide report reads it from the checkout, the review tool's Worker from GitHub), drawn
// by the review tool, which compares the two sides of a changed operation field by field. Pure and browser-safe.

type Json = z.output<ReturnType<typeof z.json>>;
const JsonObjectSchema = z.record(z.string(), z.json());
type JsonObject = z.output<typeof JsonObjectSchema>;

/** A JSON Schema, as far as documenting one goes. */
export const SchemaNodeSchema = z.object({
  /** The component it was referenced as, such as `Camera`. */
  'x-ref': z.string().optional(),
  /** Set where a schema refers back to itself, which is not expanded again. */
  'x-recursive': z.boolean().optional(),
  type: z.union([z.string(), z.array(z.string())]).optional(),
  format: z.string().optional(),
  description: z.string().optional(),
  enum: z.array(z.json()).optional(),
  const: z.json().optional(),
  default: z.json().optional(),
  pattern: z.string().optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  minItems: z.number().optional(),
  maxItems: z.number().optional(),
  required: z.array(z.string()).optional(),
  get properties() {
    return z.record(z.string(), SchemaNodeSchema).optional();
  },
  get items() {
    return SchemaNodeSchema.optional();
  },
  get additionalProperties() {
    return z.union([z.boolean(), SchemaNodeSchema]).optional();
  },
  get oneOf() {
    return z.array(SchemaNodeSchema).optional();
  },
  get anyOf() {
    return z.array(SchemaNodeSchema).optional();
  },
  get allOf() {
    return z.array(SchemaNodeSchema).optional();
  }
});
export type SchemaNode = z.output<typeof SchemaNodeSchema>;

export const ParameterDocSchema = z.object({
  name: z.string(),
  /** `path`, `query`, `header` or `cookie`. */
  in: z.string(),
  required: z.boolean(),
  description: z.string().nullable(),
  schema: SchemaNodeSchema.nullable()
});
export type ParameterDoc = z.output<typeof ParameterDocSchema>;

export const ResponseDocSchema = z.object({
  status: z.string(),
  description: z.string(),
  schema: SchemaNodeSchema.nullable()
});
export type ResponseDoc = z.output<typeof ResponseDocSchema>;

export const RequestBodyDocSchema = z.object({
  required: z.boolean(),
  description: z.string().nullable(),
  schema: SchemaNodeSchema.nullable()
});
export type RequestBodyDoc = z.output<typeof RequestBodyDocSchema>;

export const OperationDocSchema = z.object({
  method: z.string(),
  path: z.string(),
  summary: z.string().nullable(),
  description: z.string().nullable(),
  parameters: z.array(ParameterDocSchema),
  requestBody: RequestBodyDocSchema.nullable(),
  responses: z.array(ResponseDocSchema)
});
export type OperationDoc = z.output<typeof OperationDocSchema>;

/** One side of an operation: its documentation, and its contract as the checks compare it. */
export const OperationSideSchema = z.object({
  doc: OperationDocSchema,
  /** References resolved, prose left out, laid out as JSON. */
  contract: z.string()
});
export type OperationSide = z.output<typeof OperationSideSchema>;

/** An operation where the head branch left its base, and at the head; null on the side it does not exist on. */
export const OperationDocsSchema = z.object({
  before: OperationSideSchema.nullable(),
  after: OperationSideSchema.nullable()
});
export type OperationDocs = z.output<typeof OperationDocsSchema>;

// An API document as far as finding an operation in it goes: the current operations under `paths`, and every
// version still served, each in its own document, under `x-operation-contracts`.
const OperationSchema = z.object({
  operationId: z.string(),
  'x-operation-version': z.int(),
  summary: z.string().optional(),
  description: z.string().optional()
});
type Operation = z.output<typeof OperationSchema>;
const PathsSchema = z.object({
  paths: z.record(z.string(), z.record(z.string(), z.json())).catch({}),
  'x-operation-contracts': z.array(ReleaseDocumentSchema).catch([])
});
export type Paths = z.output<typeof PathsSchema>;

export interface Located {
  method: string;
  path: string;
  operation: Operation;
  /** The operation and its path item as written, and the document their references point into. */
  raw: Json;
  item: Record<string, Json>;
  document: ReleaseDocument;
}

function* operationsIn(document: ReleaseDocument): Generator<Located> {
  const { paths } = PathsSchema.parse(document);
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, raw] of Object.entries(item)) {
      const operation = OperationSchema.safeParse(raw);
      if (operation.success)
        yield { method: method.toUpperCase(), path, operation: operation.data, raw, item, document };
    }
  }
}

/** `organisations.cameras.create@1` as its id and version. */
export function operationParts(operation: string): [string, number] {
  const at = operation.lastIndexOf('@');
  return [operation.slice(0, at), Number(operation.slice(at + 1))];
}

/** Where `operationId@version` is served, and what it says of itself, from whichever document still has it. */
export function locate(documents: readonly ReleaseDocument[], key: string): Located | undefined {
  const [id, version] = operationParts(key);
  const all = documents.flatMap(document => [document, ...PathsSchema.parse(document)['x-operation-contracts']]);
  for (const document of all) {
    for (const located of operationsIn(document)) {
      if (located.operation.operationId === id && located.operation['x-operation-version'] === version) return located;
    }
  }
  return undefined;
}

/** A canonical contract, as the checks compare it, laid out to be read and diffed. */
export function pretty(contract: string): string {
  return `${JSON.stringify(JSON.parse(contract), null, 2)}\n`;
}

function lookup(document: ReleaseDocument, pointer: string): Json | undefined {
  // A local JSON Pointer, `#/components/schemas/Camera`, with its `~1` and `~0` escapes.
  let node: Json | undefined = document;
  for (const part of pointer.slice(2).split('/')) {
    const object = JsonObjectSchema.safeParse(node);
    node = object.success ? object.data[part.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined;
  }
  return node;
}

/**
 * Every local reference replaced by what it refers to, named by it in `x-ref`, keeping descriptions. A reference to
 * a schema already being expanded is left as a named marker, so recursive schemas end.
 */
function resolve(value: Json, document: ReleaseDocument, trail: readonly string[]): Json {
  if (Array.isArray(value)) return value.map(item => resolve(item, document, trail));
  const object = JsonObjectSchema.safeParse(value);
  if (!object.success) return value;
  const { $ref: reference, ...siblings } = object.data;
  const pointer = z.string().startsWith('#/').safeParse(reference);
  const resolvedSiblings = Object.fromEntries(
    Object.entries(siblings).map(([key, child]) => [key, resolve(child, document, trail)])
  );
  if (!pointer.success) return reference === undefined ? resolvedSiblings : { ...resolvedSiblings, $ref: reference };
  const name = pointer.data.split('/').at(-1) ?? pointer.data;
  if (trail.includes(pointer.data)) return { 'x-ref': name, 'x-recursive': true };
  const target = JsonObjectSchema.safeParse(
    resolve(lookup(document, pointer.data) ?? {}, document, [...trail, pointer.data])
  );
  const resolved: JsonObject = target.success ? target.data : {};
  return { 'x-ref': name, ...resolved, ...resolvedSiblings };
}

const ContentSchema = z.record(z.string(), z.object({ schema: z.json().optional() })).optional();
type Content = z.output<typeof ContentSchema>;
const RawParameterSchema = z.object({
  name: z.string(),
  in: z.string(),
  required: z.boolean().optional(),
  description: z.string().optional(),
  schema: z.json().optional()
});
export type RawParameter = z.output<typeof RawParameterSchema>;
const RawParametersSchema = z.object({ parameters: z.array(RawParameterSchema).optional() });
export type RawParameters = z.output<typeof RawParametersSchema>;
const RawRequestBodySchema = z.object({
  required: z.boolean().optional(),
  description: z.string().optional(),
  content: ContentSchema
});
export type RawRequestBody = z.output<typeof RawRequestBodySchema>;
const RawResponseSchema = z.object({ description: z.string().optional(), content: ContentSchema });
export type RawResponse = z.output<typeof RawResponseSchema>;
const RawOperationSchema = RawParametersSchema.extend({
  requestBody: RawRequestBodySchema.optional(),
  responses: z.record(z.string(), RawResponseSchema).optional()
});
export type RawOperation = z.output<typeof RawOperationSchema>;

/** A body's JSON schema, or its first media type's. Schemas this view cannot read are left out rather than failing. */
function schemaOf(value: Json | undefined): SchemaNode | null {
  if (value === undefined) return null;
  return SchemaNodeSchema.safeParse(value).data ?? null;
}

/** A body's schema: its JSON one, else its first media type's, else none. */
function contentSchema(content: Content): SchemaNode | null {
  const media = content?.['application/json'] ?? Object.values(content ?? {})[0];
  return schemaOf(media?.schema);
}

/** A request body as documentation, when the operation takes one. */
function bodyOf(body: RawRequestBody | undefined): RequestBodyDoc | null {
  if (!body) return null;
  return {
    required: body.required ?? false,
    description: body.description ?? null,
    schema: contentSchema(body.content)
  };
}

/** An operation as documentation: its own parameters over its path's, its body, and its responses by status. */
export function describe(located: Located): OperationDoc {
  const { document } = located;
  const operation = RawOperationSchema.parse(resolve(located.raw, document, []));
  const shared = RawParametersSchema.parse(resolve(located.item, document, [])).parameters ?? [];
  const own = operation.parameters ?? [];
  const parameters = [...shared.filter(p => !own.some(o => o.in === p.in && o.name === p.name)), ...own];
  return OperationDocSchema.parse({
    method: located.method,
    path: located.path,
    summary: located.operation.summary ?? null,
    description: located.operation.description ?? null,
    parameters: parameters.map(parameter => ({
      name: parameter.name,
      in: parameter.in,
      required: parameter.required ?? false,
      description: parameter.description ?? null,
      schema: schemaOf(parameter.schema)
    })),
    requestBody: bodyOf(operation.requestBody),
    responses: Object.entries(operation.responses ?? {})
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([status, response]) => ({
        status,
        description: response.description ?? '',
        schema: contentSchema(response.content)
      }))
  });
}

/** One side of an operation, from the document as it was there; null where the document doesn't have it. */
export function operationSide(document: ReleaseDocument, operation: string): OperationSide | null {
  const contract = contractsOf(document).get(operation);
  const located = locate([document], operation);
  if (!contract || !located) return null;
  return { doc: describe(located), contract: pretty(contract) };
}
