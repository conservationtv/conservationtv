import type { DescribedResponse } from '@conservationtv/versioned-api/server';
import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { z } from 'zod';
import { requireAdministrator, useAdministrator } from '../admin/access.ts';
import {
  ConsumerTokenSchema,
  deleteConsumer,
  listConsumers,
  setConsumer,
  suspendConsumer
} from '../admin/consumers.ts';
import { GatekeeperError } from '../errors.ts';
import { ConsumerNamespaceSchema, GrantSubjectSchema } from '../grants/identifiers.ts';
import {
  deleteQuota,
  GrantStatusSchema,
  LimitSchema,
  listGrants,
  listQuotas,
  listIrohRelays,
  listRelays,
  setRelayDraining,
  listSessions,
  MonthSchema,
  OrganisationSchema,
  QuotaLimitsSchema,
  readMeteredUsage,
  revokeGrants,
  setQuota
} from '../tenants/records.ts';
import {
  accessDenied,
  conflict,
  invalidRequest,
  notFound,
  operationVersion,
  strictJsonBody,
  unavailable,
  validator,
  versionMismatch
} from './openapi.ts';

// The administrators' API, beneath /admin/api: behind Cloudflare Access, for any namespace. The admin UI (/admin) and
// the CLI call it, and Pulumi sets each stack's consumers through it with an Access service token.

/** A failure response an operation adds to the common ones, by status. */
type ExtraResponses = Record<number, DescribedResponse>;

const responses = (description: string, extra: ExtraResponses = {}) => ({
  200: { description },
  400: invalidRequest,
  401: accessDenied,
  412: versionMismatch,
  503: unavailable,
  ...extra
});

const NamespaceParamsSchema = z.strictObject({ namespace: ConsumerNamespaceSchema });
export type NamespaceParams = z.output<typeof NamespaceParamsSchema>;
const TenantParamsSchema = z.strictObject({ namespace: ConsumerNamespaceSchema, organisation: OrganisationSchema });
export type TenantParams = z.output<typeof TenantParamsSchema>;
const GrantIdSchema = z.string().regex(/^grt_[0-9A-Z]{26}$/u, 'Expected a grant ID');
export type GrantId = z.output<typeof GrantIdSchema>;

const noStore = { 'Cache-Control': 'no-store' };

export default new Hono()
  .use(requireAdministrator)
  .get(
    '/identity',
    describeRoute({
      operationId: 'admin.identity.get',
      ...operationVersion(1),
      summary: 'Who you are',
      description: 'The administrator Cloudflare Access admitted the request as.',
      responses: responses('The administrator')
    }),
    c => {
      const administrator = useAdministrator();
      return c.json({ identity: administrator.identity, kind: administrator.kind }, 200, noStore);
    }
  )
  .get(
    '/consumers',
    describeRoute({
      operationId: 'admin.consumers.list',
      ...operationVersion(1),
      summary: "List the environment's consumers",
      description: 'Tokens are never returned: gatekeeper keeps only their digests.',
      responses: responses('The consumers')
    }),
    async c => c.json({ consumers: await listConsumers() }, 200, noStore)
  )
  .put(
    '/consumers/:namespace',
    describeRoute({
      operationId: 'admin.consumers.set',
      ...operationVersion(1),
      summary: 'Create a consumer or replace its token',
      description:
        "Its MoQ roots are placed beneath its namespace. A new token replaces the old one at once, with no overlap; the token it already has changes nothing, so Pulumi applies each stack's consumers on every release. `conflict` (409) if another consumer holds the token.",
      responses: responses('The consumer, and whether anything changed', { 404: notFound, 409: conflict })
    }),
    validator('param', NamespaceParamsSchema),
    strictJsonBody,
    validator('json', z.strictObject({ token: ConsumerTokenSchema })),
    async c => {
      const { namespace } = c.req.valid('param');
      const result = await setConsumer(namespace, c.req.valid('json').token, useAdministrator().identity);
      return c.json(result, 200, noStore);
    }
  )
  .patch(
    '/consumers/:namespace',
    describeRoute({
      operationId: 'admin.consumers.update',
      ...operationVersion(1),
      summary: 'Suspend or resume a consumer',
      description:
        "A suspended consumer's token is refused until it is resumed. Credentials it already holds last until they expire; revoke its grants to end them sooner.",
      responses: responses('The consumer', { 404: notFound })
    }),
    validator('param', NamespaceParamsSchema),
    strictJsonBody,
    validator('json', z.strictObject({ suspended: z.boolean() })),
    async c => {
      const { namespace } = c.req.valid('param');
      const consumer = await suspendConsumer(namespace, c.req.valid('json').suspended, useAdministrator().identity);
      return c.json(consumer, 200, noStore);
    }
  )
  .delete(
    '/consumers/:namespace',
    describeRoute({
      operationId: 'admin.consumers.delete',
      ...operationVersion(1),
      summary: 'Remove a consumer',
      description: 'Its token stops working. Its grants, sessions, usage and quotas are kept.',
      responses: responses('Removed', { 404: notFound })
    }),
    validator('param', NamespaceParamsSchema),
    async c => {
      await deleteConsumer(c.req.valid('param').namespace, useAdministrator().identity);
      return c.json({ deleted: true as const }, 200, noStore);
    }
  )
  .get(
    '/grants',
    describeRoute({
      operationId: 'admin.grants.list',
      ...operationVersion(1),
      summary: 'List grants',
      description:
        'Grant audit records, newest first, by namespace, organisation, subject and status (`active` by default). Pass the last ID of a page as `before` for the next.',
      responses: responses('The grants')
    }),
    validator(
      'query',
      z.strictObject({
        namespace: ConsumerNamespaceSchema.optional(),
        organisation: OrganisationSchema.optional(),
        subject: GrantSubjectSchema.optional(),
        status: GrantStatusSchema,
        before: GrantIdSchema.optional(),
        limit: LimitSchema
      })
    ),
    async c => c.json({ grants: await listGrants(c.req.valid('query')) }, 200, noStore)
  )
  .post(
    '/grants/:id/revoke',
    describeRoute({
      operationId: 'admin.grants.revoke',
      ...operationVersion(1),
      summary: 'Revoke a grant',
      description:
        "Its Iroh lease stops admitting at once, and its MoQ sessions close at their next revalidation. `not_found` (404) for a grant that doesn't exist or is already revoked.",
      responses: responses('Revoked', { 404: notFound })
    }),
    validator('param', z.strictObject({ id: GrantIdSchema })),
    async c => {
      const revoked = await revokeGrants({ id: c.req.valid('param').id }, useAdministrator().identity);
      if (revoked === 0) throw new GatekeeperError('not_found');
      return c.json({ revoked }, 200, noStore);
    }
  )
  .post(
    '/grants/revoke',
    describeRoute({
      operationId: 'admin.grants.revokeMatching',
      ...operationVersion(1),
      summary: 'Revoke every grant of a subject or organisation',
      description:
        "Revokes the namespace's unrevoked grants for the subject and/or organisation given (at least one), as `admin.grants.revoke` does each.",
      responses: responses('How many were revoked')
    }),
    strictJsonBody,
    validator(
      'json',
      z
        .strictObject({
          namespace: ConsumerNamespaceSchema,
          organisation: OrganisationSchema.optional(),
          subject: GrantSubjectSchema.optional()
        })
        .refine(target => target.organisation !== undefined || target.subject !== undefined, {
          message: 'Name an organisation or a subject'
        })
    ),
    async c => c.json({ revoked: await revokeGrants(c.req.valid('json'), useAdministrator().identity) }, 200, noStore)
  )
  .get(
    '/sessions',
    describeRoute({
      operationId: 'admin.sessions.list',
      ...operationVersion(1),
      summary: 'List live MoQ sessions',
      description: "The session ledger's open sessions, newest first, by namespace, organisation and relay node.",
      responses: responses('The open sessions')
    }),
    validator(
      'query',
      z.strictObject({
        namespace: ConsumerNamespaceSchema.optional(),
        organisation: OrganisationSchema.optional(),
        node: z.string().min(1).max(64).optional(),
        limit: LimitSchema
      })
    ),
    async c => c.json({ sessions: await listSessions(c.req.valid('query')) }, 200, noStore)
  )
  .get(
    '/usage',
    describeRoute({
      operationId: 'admin.usage.get',
      ...operationVersion(1),
      summary: 'Read usage',
      description:
        'Bytes and minutes per organisation for a calendar month (UTC, the current one by default): bytes as ended ' +
        "sessions reported them, and as the relays metered the organisation's traffic every minute, live sessions " +
        'included.',
      responses: responses('Usage per organisation')
    }),
    validator(
      'query',
      z.strictObject({
        namespace: ConsumerNamespaceSchema.optional(),
        organisation: OrganisationSchema.optional(),
        month: MonthSchema.optional()
      })
    ),
    async c => c.json(await readMeteredUsage(c.req.valid('query')), 200, noStore)
  )
  .get(
    '/quotas',
    describeRoute({
      operationId: 'admin.quotas.list',
      ...operationVersion(1),
      summary: 'List quotas',
      description: "Each organisation's limits, with what counts against them now. Without one, it is unlimited.",
      responses: responses('The quotas')
    }),
    validator('query', z.strictObject({ namespace: ConsumerNamespaceSchema.optional() })),
    async c => c.json({ quotas: await listQuotas(c.req.valid('query').namespace) }, 200, noStore)
  )
  .put(
    '/quotas/:namespace/:organisation',
    describeRoute({
      operationId: 'admin.quotas.set',
      ...operationVersion(1),
      summary: "Set an organisation's quotas",
      description: 'As `quotas.set`, for any namespace.',
      responses: responses("The organisation's quotas")
    }),
    validator('param', TenantParamsSchema),
    strictJsonBody,
    validator('json', QuotaLimitsSchema),
    async c => {
      const tenant = c.req.valid('param');
      return c.json(await setQuota(tenant, c.req.valid('json'), useAdministrator().identity), 200, noStore);
    }
  )
  .delete(
    '/quotas/:namespace/:organisation',
    describeRoute({
      operationId: 'admin.quotas.delete',
      ...operationVersion(1),
      summary: "Remove an organisation's quotas",
      description: 'It is unlimited from then on.',
      responses: responses('Removed', { 404: notFound })
    }),
    validator('param', TenantParamsSchema),
    async c => {
      await deleteQuota(c.req.valid('param'), useAdministrator().identity);
      return c.json({ deleted: true as const }, 200, noStore);
    }
  )
  .get(
    '/relays',
    describeRoute({
      operationId: 'admin.relays.list',
      ...operationVersion(1),
      summary: 'List the MoQ relays',
      description:
        'Each relay gatekeeper places on: its capacity and budgets, its expected load from the session ledger, its live sessions, and whether it has gone silent (stopped revalidating its sessions), is cut off from every other relay (isolated, by its links as the relays last reported them) or is being drained, each of which keeps it out of placement; and its links to the other relays. Also what its machine was last read to be using of its CPU and memory, as fractions, against their soft and hard limits: a relay over a soft limit is passed over, and nothing is placed on or admitted to one over a hard limit.',
      responses: responses('The relays')
    }),
    async c => c.json({ relays: await listRelays() }, 200, noStore)
  )
  .put(
    '/relays/:node/drain',
    describeRoute({
      operationId: 'admin.relays.drain',
      ...operationVersion(1),
      summary: 'Drain a MoQ relay, or stop draining it',
      description:
        "While a relay drains, placement passes over it and the peer list quotes every link to or from it at a high cost, so routes through it lose to any other; the sessions already on it are left to end. `not_found` (404) for a relay gatekeeper doesn't place on.",
      responses: responses('Whether the relay is draining, and since when', { 404: notFound })
    }),
    validator('param', z.strictObject({ node: z.string().min(1).max(64) })),
    strictJsonBody,
    validator('json', z.strictObject({ draining: z.boolean() })),
    async c => {
      const { node } = c.req.valid('param');
      const { draining } = c.req.valid('json');
      return c.json(await setRelayDraining(node, draining, useAdministrator().identity), 200, noStore);
    }
  )
  .get(
    '/iroh',
    describeRoute({
      operationId: 'admin.iroh.list',
      ...operationVersion(1),
      summary: 'List the Iroh relays',
      description:
        'The URL every endpoint is given, how many leases admit an endpoint to it now, and each relay behind it: whether it is the one in use (the others stand by, and admit nobody), the endpoints connected to it and what it carries, and what its machine was last read to be using of its CPU and memory.',
      responses: responses('The Iroh relays')
    }),
    async c => c.json(await listIrohRelays(), 200, noStore)
  );
