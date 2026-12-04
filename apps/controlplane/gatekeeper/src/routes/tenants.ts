import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { z } from 'zod';
import { useConsumer } from '../grants/consumer.ts';
import { requireConsumer } from '../middleware/consumer.ts';
import {
  LimitSchema,
  listQuotas,
  listSessions,
  MonthSchema,
  OrganisationSchema,
  QuotaLimitsSchema,
  readUsage,
  setQuota
} from '../tenants/records.ts';
import {
  invalidRequest,
  operationVersion,
  strictJsonBody,
  unauthorized,
  unavailable,
  validator,
  versionMismatch
} from './openapi.ts';

// What a consumer can read and set of its own tenants: the organisations beneath its namespace. Each operation is
// limited to the namespace of the consumer token presented. Live traffic meters are the relays' `.stats` broadcasts,
// which a stats capability reads; these are the records gatekeeper keeps and enforces.

const responses = (description: string) => ({
  200: { description },
  400: invalidRequest,
  401: unauthorized,
  412: versionMismatch,
  503: unavailable
});

export default new Hono()
  .get(
    '/sessions',
    describeRoute({
      operationId: 'sessions.list',
      ...operationVersion(1),
      summary: "List the namespace's live MoQ sessions",
      description:
        "What is live on the relays in the consumer's namespace, newest first: each session's organisation, path, " +
        "subject, relay node and kind, from gatekeeper's session ledger. `live` is false for a session that has stopped revalidating.",
      responses: responses("The namespace's open sessions")
    }),
    requireConsumer,
    validator('query', z.strictObject({ organisation: OrganisationSchema.optional(), limit: LimitSchema })),
    async c => {
      const { organisation, limit } = c.req.valid('query');
      const sessions = await listSessions({ namespace: useConsumer().namespace, organisation, limit });
      c.header('Cache-Control', 'no-store');
      return c.json({ sessions }, 200);
    }
  )
  .get(
    '/usage',
    describeRoute({
      operationId: 'usage.get',
      ...operationVersion(1),
      summary: "Read the namespace's usage",
      description:
        'Bytes and minutes per organisation for a calendar month (UTC, the current one by default), from the sessions ' +
        'that ended in it. Relays report bytes only at the end of a session, so this suits billing totals; live meters ' +
        "are the relays' `.stats` broadcasts.",
      responses: responses('Usage per organisation')
    }),
    requireConsumer,
    validator('query', z.strictObject({ organisation: OrganisationSchema.optional(), month: MonthSchema.optional() })),
    async c => {
      const { organisation, month } = c.req.valid('query');
      const result = await readUsage({ namespace: useConsumer().namespace, organisation, month });
      c.header('Cache-Control', 'no-store');
      return c.json(result, 200);
    }
  )
  .get(
    '/quotas',
    describeRoute({
      operationId: 'quotas.get',
      ...operationVersion(1),
      summary: "Read the namespace's quotas",
      description:
        "Each organisation's limits in the consumer's namespace, with what counts against them now. An organisation " +
        'without a quota is unlimited.',
      responses: responses('Quotas per organisation')
    }),
    requireConsumer,
    async c => {
      const quotas = await listQuotas(useConsumer().namespace);
      c.header('Cache-Control', 'no-store');
      return c.json({ quotas }, 200);
    }
  )
  .put(
    '/quotas/:organisation',
    describeRoute({
      operationId: 'quotas.set',
      ...operationVersion(1),
      summary: "Set an organisation's quotas",
      description:
        "Replaces the organisation's limits (null, or left out, is unlimited). Gatekeeper enforces them on new credentials and " +
        'sessions at once, and closes live sessions over them at their next revalidation, newest first.',
      responses: responses("The organisation's quotas")
    }),
    requireConsumer,
    validator('param', z.strictObject({ organisation: OrganisationSchema })),
    strictJsonBody,
    validator('json', QuotaLimitsSchema),
    async c => {
      const { organisation } = c.req.valid('param');
      const { namespace } = useConsumer();
      const quota = await setQuota({ namespace, organisation }, c.req.valid('json'), `consumer:${namespace}`);
      c.header('Cache-Control', 'no-store');
      return c.json(quota, 200);
    }
  );
