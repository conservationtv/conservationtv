import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { z } from 'zod';
import { transaction, trustedTransaction } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import { requirePrincipal, useUser } from '../middleware/principal.ts';
import { getAccount, isGlobalAdmin, updateAccount } from '../services/account.ts';
import {
  invalidRequest,
  notFound,
  operationVersion,
  unauthenticated,
  unavailable,
  validator,
  versionMismatch
} from './openapi.ts';

// The signed-in account's own row, read and edited through its request session: row-level security, not the query,
// decides which row that is. Versions belong to individual operations; keep their declarations together.
export default new Hono()
  .get(
    '/',
    describeRoute({
      operationId: 'account.get',
      ...operationVersion(1),
      summary: 'Read your account',
      description: 'The signed-in account, as its row-level security lets it see itself.',
      responses: {
        200: { description: 'The signed-in account' },
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    async c => {
      const principal = useUser();
      const row = await transaction(() => getAccount(principal.id));
      if (!row) throw new ApiFailure('not_found');
      c.header('Cache-Control', 'no-store');
      return c.json(row, 200);
    }
  )
  .get(
    '/permissions',
    describeRoute({
      operationId: 'account.permissions.get',
      ...operationVersion(1),
      summary: 'Read what you may do outside an organisation',
      description:
        'What the signed-in account may do that belongs to no organisation: whether it may create organisations, as global administrators may. What it may do in one is `organisations.access.get`.',
      responses: {
        200: { description: 'What the signed-in account may do' },
        401: unauthenticated,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    async c => {
      const principal = useUser();
      const createOrganisations = await trustedTransaction(() => isGlobalAdmin(principal.id));
      c.header('Cache-Control', 'no-store');
      return c.json({ createOrganisations }, 200);
    }
  )
  .patch(
    '/',
    describeRoute({
      operationId: 'account.update',
      ...operationVersion(1),
      summary: 'Update your account',
      description:
        'Changes the profile fields of the signed-in account. Email and verification change through `/auth`.',
      responses: {
        200: { description: 'The updated account' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator(
      'json',
      z
        .strictObject({
          name: z.string().trim().min(1).max(120).optional().describe('The display name.'),
          image: z.url().max(2048).nullable().optional().describe('An avatar URL, or null to remove it.')
        })
        .refine(changes => Object.keys(changes).length > 0, 'Provide at least one field to change')
    ),
    async c => {
      const principal = useUser();
      const changes = c.req.valid('json');
      const row = await transaction(() => updateAccount(principal.id, changes));
      // An update that reaches no row means the account is not visible to this session.
      if (!row) throw new ApiFailure('not_found');
      c.header('Cache-Control', 'no-store');
      return c.json(row, 200);
    }
  );
