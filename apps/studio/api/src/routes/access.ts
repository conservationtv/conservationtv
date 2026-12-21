import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { ApiFailure } from '../errors.ts';
import { requirePrincipal } from '../middleware/principal.ts';
import { heldPermissions } from '../permissions/enforce.ts';
import type { Permission } from '../permissions/vocabulary.ts';
import {
  invalidRequest,
  notFound,
  operationVersion,
  unauthenticated,
  unavailable,
  validator,
  versionMismatch
} from './openapi.ts';
import { OrganisationParamsSchema } from './topology.ts';

// What the caller may do in an organisation, read once by a client and checked from then on without asking again:
// the studio's pages read it as they open an organisation, and offer only what it allows. The API decides regardless,
// from the same grants (src/permissions/).

const DESCRIPTION =
  "Everything the caller may do in the organisation, each as `<resource>.<action>` (`cameras.edit`, `cameras.operate`): row-level security's actions on each table, and those only the API checks, which operations list as `x-permissions`. From every role the caller holds there, directly or through a role that includes it. `changesAt` is when the answer next changes by time alone, as a time-limited role ends or one begins (null for none); granting or revoking a role changes it at any time, so read it again after either, and after any `forbidden`. `not_found` for an organisation the caller has no part in.";

/** The permissions version 1 names: those the studio knew before the organisation controller's decisions. */
type PermissionV1 = Exclude<Permission, 'decisions.read'>;

/** Whether version 1 names `permission`. */
function isPermissionV1(permission: Permission): permission is PermissionV1 {
  return permission !== 'decisions.read';
}

const app = new Hono()
  .get(
    '/',
    describeRoute({
      operationId: 'organisations.access.get',
      ...operationVersion(1),
      summary: 'Read what you may do',
      description: DESCRIPTION,
      responses: {
        200: { description: 'What the caller may do' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    async c => {
      const { id } = c.req.valid('param');
      const held = await heldPermissions(id);
      if (held.permissions.size === 0) throw new ApiFailure('not_found');
      const held1 = [...held.permissions];
      // As they were before the organisation controller's decisions could be read.
      const permissions: PermissionV1[] = held1.filter(isPermissionV1);
      permissions.sort();
      c.header('Cache-Control', 'no-store');
      return c.json({ permissions, changesAt: held.changesAt?.toISOString() ?? null }, 200);
    }
  )
  .get(
    '/',
    describeRoute({
      operationId: 'organisations.access.get',
      ...operationVersion(2),
      summary: 'Read what you may do',
      description: DESCRIPTION,
      responses: {
        200: { description: 'What the caller may do' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    async c => {
      const { id } = c.req.valid('param');
      const held = await heldPermissions(id);
      if (held.permissions.size === 0) throw new ApiFailure('not_found');
      const permissions: Permission[] = [...held.permissions].sort();
      c.header('Cache-Control', 'no-store');
      return c.json({ permissions, changesAt: held.changesAt?.toISOString() ?? null }, 200);
    }
  );

export default app;
