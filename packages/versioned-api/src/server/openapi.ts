import type { StandardSchemaV1 } from '@standard-schema/spec';
import { getDotPath } from '@standard-schema/utils';
import type { ValidationTargets } from 'hono';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { resolver, validator as openApiValidator, type ResponsesWithResolver } from 'hono-openapi';
import { DuplicateMemberError, parseStrictJson } from './json.js';
import { ApiErrorSchema } from './schemas.js';

export interface OperationVersionExtension {
  'x-operation-version': number;
}

/** Declare a separately registered contract. Released versions are immutable; keep old routes to serve old clients. */
export function operationVersion(version: number): OperationVersionExtension {
  if (!Number.isSafeInteger(version) || version < 1)
    throw new Error('Operation version must be a positive safe integer');
  return { 'x-operation-version': version };
}

const PermissionNamesSchema = z.array(z.string().min(1)).nonempty();
type PermissionNames = z.output<typeof PermissionNamesSchema>;

const AllOfSchema = z.strictObject({ allOf: PermissionNamesSchema });
/** Every one of the permissions it names. */
export type AllOf = z.output<typeof AllOfSchema>;
const AnyOfSchema = z.strictObject({ anyOf: PermissionNamesSchema });
/** Any one of the permissions it names. */
export type AnyOf = z.output<typeof AnyOfSchema>;

/**
 * What an operation requires of its caller, as `x-permissions` declares it: every permission named, or any one of
 * them. The names are the application's own; the router reads the declaration when the operation is registered, so a
 * malformed one fails then, and hands it to `aroundOperation` with the operation.
 */
export const PermissionRequirementSchema = z.union([AllOfSchema, AnyOfSchema]);
export type PermissionRequirement = z.output<typeof PermissionRequirementSchema>;

/** Every one of the named permissions. */
export interface AllOfPermissions<Name extends string> {
  allOf: Name[];
}
/** Any one of the named permissions. */
export interface AnyOfPermissions<Name extends string> {
  anyOf: Name[];
}

/** An operation's requirement, spread into its `describeRoute` as `operationVersion` is: see `PermissionRequirement`. */
export interface PermissionsExtension<Name extends string = PermissionNames[number]> {
  'x-permissions': AllOfPermissions<Name> | AnyOfPermissions<Name>;
}

export interface WebSocketExtension {
  'x-websocket': true;
}

/**
 * Declare a route clients connect to as a WebSocket rather than call. It is versionless: the SDK gives its address
 * rather than sending it, since a browser can send no `Operation-Version` with the handshake, and what is said over the
 * socket versions itself. Give a new address for a change the old one can't carry.
 */
export function webSocket(): WebSocketExtension {
  return { 'x-websocket': true };
}

/** One described response, as hono-openapi accepts under `responses`. */
export type DescribedResponse = ResponsesWithResolver[string];

/** An OpenAPI response whose body is `schema` as JSON. Success bodies are inferred from the handlers at generation. */
export function jsonResponse(description: string, schema: StandardSchemaV1): DescribedResponse {
  return { description, content: { 'application/json': { schema: resolver(schema) } } };
}

/** An OpenAPI response in the family's `{ error, error_description }` shape. */
export function errorResponse(description: string): DescribedResponse {
  return jsonResponse(description, ApiErrorSchema);
}

export const versionMismatch: DescribedResponse = errorResponse('The selected operation version is not served');

interface ValidationResult {
  success: boolean;
  error?: ReadonlyArray<StandardSchemaV1.Issue>;
}

/** Validation hook that throws so the app's error handler renders every 400 in the same shape. */
function invalid(result: ValidationResult): void {
  if (result.success) return;
  const message = (result.error ?? [])
    .map(issue => {
      const path = getDotPath(issue);
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
  throw new HTTPException(400, { message: message || 'Invalid request' });
}

/** Keep schemas inline while applying the API's error format and preserving hono-openapi metadata and inference. */
export function validator<Schema extends StandardSchemaV1, Target extends keyof ValidationTargets>(
  target: Target,
  schema: Schema
) {
  return openApiValidator(target, schema, invalid);
}

/**
 * Refuse JSON bodies that aren't `application/json` or that repeat a member name, before the validator parses them.
 * Hono caches the body text, so the validator reads the same bytes checked here.
 */
export const strictJsonBody = createMiddleware(async (c, next) => {
  // Media type first, then a strict parse; either failure is a 400 rendered by the common error handler.
  if (!/^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? '')) {
    throw new HTTPException(400, { message: 'Expected Content-Type: application/json' });
  }
  try {
    parseStrictJson(await c.req.text());
  } catch (error) {
    const message = error instanceof DuplicateMemberError ? error.message : 'Malformed JSON';
    throw new HTTPException(400, { message, cause: error });
  }
  await next();
});
