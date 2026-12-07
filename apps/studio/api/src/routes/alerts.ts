import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { z } from 'zod';
import { AlertTargetInputSchema } from '../alerts/kinds.ts';
import { sendTestAlert } from '../alerts/notifiers.tsx';
import { pokeOrganisationAlerts } from '../alerts/pokes.ts';
import { audited } from '../audit/audit.ts';
import { transaction } from '../db/transaction.ts';
import { useEnvironment } from '../env/env.ts';
import { ApiFailure } from '../errors.ts';
import { requirePrincipal } from '../middleware/principal.ts';
import {
  createAlertDestination,
  deleteAlertDestination,
  getAlertDestination,
  listAlertDestinations,
  listAlertIncidents,
  readAlertTarget,
  updateAlertDestination
} from '../services/alerts.ts';
import { getOrganisation } from '../services/organisations.ts';
import {
  forbidden,
  invalidReference,
  invalidRequest,
  notFound,
  operationVersion,
  unauthenticated,
  unavailable,
  validator,
  versionMismatch
} from './openapi.ts';

const OrganisationParamsSchema = z.object({ id: z.uuid().describe('The organisation.') });
export type OrganisationParams = z.output<typeof OrganisationParamsSchema>;
const DestinationParamsSchema = OrganisationParamsSchema.extend({
  destinationId: z.uuid().describe('The alert destination.')
});
export type DestinationParams = z.output<typeof DestinationParamsSchema>;

const NameSchema = z.string().trim().min(1).max(120).describe('What the destination is called in the studio.');
export type Name = z.output<typeof NameSchema>;
const NetworkIdsSchema = z
  .array(z.uuid())
  .max(50)
  .nullable()
  .describe(
    'Only incidents about something on one of these networks: a device on it, a delivery from it, an output whose agent is on it. Null for every incident, wherever it is; an incident about something on no network (a channel, a camera on the internet) reaches only destinations with null.'
  );
export type NetworkIds = z.output<typeof NetworkIdsSchema>;

const NewDestinationSchema = z.strictObject({
  name: NameSchema,
  enabled: z.boolean().default(true).describe('Whether alerts are sent to it. On by default.'),
  networkIds: NetworkIdsSchema.default(null),
  target: AlertTargetInputSchema.describe(
    "Where it reaches, by its kind: a `webhook`'s https `url` (its signing secret is made by the API, and returned), a `discord` channel's webhook `url`, or `email` `recipients`."
  )
});
export type NewDestination = z.output<typeof NewDestinationSchema>;

const DestinationChangesSchema = z
  .strictObject({
    name: NameSchema.optional(),
    enabled: z.boolean().optional(),
    networkIds: NetworkIdsSchema.optional(),
    target: AlertTargetInputSchema.optional().describe(
      'Where it reaches now: of the kind it was made as. A webhook keeps its signing secret.'
    )
  })
  .refine(changes => Object.keys(changes).length > 0, 'Provide at least one field to change');
export type DestinationChanges = z.output<typeof DestinationChangesSchema>;

/** How far back resolved incidents are listed. */
const RESOLVED_LISTED_MS = 7 * 24 * 60 * 60 * 1000;

const DESTINATION_DESCRIPTION =
  "Each with its `kind` (`webhook`, `discord` or `email`), whether it is `enabled`, the `networkIds` it is narrowed to (null for none), when an alert last reached it, and `lastError`, why the last that didn't failed, while it still fails.";

// An organisation's alerts (src/alerts): where they go, and what they are about. An incident is something the
// organisation asks for that has been failing of itself for a minute (a root cause, as `organisations.status.get` has
// it), until it has been well again for two; each enabled destination it reaches is sent an alert when it opens and when
// it resolves, and, as the destination can, when what it affects changes. Members read the destinations and incidents;
// administrators manage the destinations, and alone read where each reaches.
export default new Hono()
  .get(
    '/destinations',
    describeRoute({
      operationId: 'organisations.alerts.destinations.list',
      ...operationVersion(1),
      summary: "List an organisation's alert destinations",
      description: `${DESTINATION_DESCRIPTION} Without where each reaches, which only \`organisations.alerts.destinations.get\` reads, for administrators.`,
      responses: {
        200: { description: 'The destinations, oldest first' },
        400: invalidRequest,
        401: unauthenticated,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    async c => {
      const { id } = c.req.valid('param');
      const destinations = await transaction(() => listAlertDestinations(id));
      c.header('Cache-Control', 'no-store');
      return c.json({ destinations }, 200);
    }
  )
  .post(
    '/destinations',
    describeRoute({
      operationId: 'organisations.alerts.destinations.create',
      ...operationVersion(1),
      summary: 'Add an alert destination',
      description:
        "Administrators only. Returned with its `target`: a webhook's with the `signingSecret` it signs every delivery with (Standard Webhooks). It is told of incidents that are open already, as well as those to come.",
      responses: {
        201: { description: 'The new destination' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        412: versionMismatch,
        422: invalidReference,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('secrets'),
    validator('param', OrganisationParamsSchema),
    validator('json', NewDestinationSchema),
    async c => {
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const row = await transaction(async () => {
        const destination = await createAlertDestination(id, body);
        const created = await getAlertDestination(id, destination.id);
        return created!;
      });
      pokeOrganisationAlerts(id);
      c.header('Cache-Control', 'no-store');
      return c.json(row, 201);
    }
  )
  .get(
    '/destinations/:destinationId',
    describeRoute({
      operationId: 'organisations.alerts.destinations.get',
      ...operationVersion(1),
      summary: 'Read an alert destination',
      description: `${DESTINATION_DESCRIPTION} Its \`target\`, where it reaches (a webhook's with its \`signingSecret\`), for administrators; null for other members.`,
      responses: {
        200: { description: 'The destination' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', DestinationParamsSchema),
    async c => {
      const { id, destinationId } = c.req.valid('param');
      const row = await transaction(() => getAlertDestination(id, destinationId));
      if (!row) throw new ApiFailure('not_found');
      c.header('Cache-Control', 'no-store');
      return c.json(row, 200);
    }
  )
  .patch(
    '/destinations/:destinationId',
    describeRoute({
      operationId: 'organisations.alerts.destinations.update',
      ...operationVersion(1),
      summary: 'Change an alert destination',
      description:
        'Administrators only: its name, whether it is on, its networks, or where it reaches, of the kind it was made as (`immutable` otherwise). A webhook keeps its signing secret when its URL changes. A destination switched off is sent nothing, and is not told afterwards of what happened meanwhile.',
      responses: {
        200: { description: 'The updated destination' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        422: invalidReference,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('secrets'),
    validator('param', DestinationParamsSchema),
    validator('json', DestinationChangesSchema),
    async c => {
      const { id, destinationId } = c.req.valid('param');
      const body = c.req.valid('json');
      const row = await transaction(async () => {
        await updateAlertDestination(id, destinationId, body);
        const updated = await getAlertDestination(id, destinationId);
        return updated!;
      });
      pokeOrganisationAlerts(id);
      c.header('Cache-Control', 'no-store');
      return c.json(row, 200);
    }
  )
  .delete(
    '/destinations/:destinationId',
    describeRoute({
      operationId: 'organisations.alerts.destinations.delete',
      ...operationVersion(1),
      summary: 'Remove an alert destination',
      description: 'Administrators only. It is sent nothing more, not even the resolution of incidents it was told of.',
      responses: {
        204: { description: 'Removed' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', DestinationParamsSchema),
    async c => {
      const { id, destinationId } = c.req.valid('param');
      await transaction(() => deleteAlertDestination(id, destinationId));
      return c.body(null, 204);
    }
  )
  .post(
    '/destinations/:destinationId/test',
    describeRoute({
      operationId: 'organisations.alerts.destinations.test',
      ...operationVersion(1),
      summary: 'Send a test alert',
      description:
        "Administrators only. Sends the destination an alert about nothing, now, whether or not it is enabled: a webhook's is of type `test`. Answers whether it was `delivered`, and if not, the `error`.",
      responses: {
        200: { description: 'Whether it was delivered' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', DestinationParamsSchema),
    async c => {
      // The destination and where it reaches are read as the caller, so only an administrator reads the target; the
      // test is sent outside the transaction, and how it went is the answer, whichever way it went.
      const { id, destinationId } = c.req.valid('param');
      const environment = useEnvironment();
      const found = await transaction(async () => {
        // A destination the caller can't see is not found; one whose target they can't read is forbidden them.
        const destination = await getAlertDestination(id, destinationId);
        if (!destination) throw new ApiFailure('not_found');
        const target = await readAlertTarget(id, destinationId);
        if (!target) throw new ApiFailure('forbidden');
        const organisation = await getOrganisation(id);
        return { destination, target, organisationName: organisation?.name ?? '' };
      });
      const { destination, target, organisationName } = found;
      const link = new URL(`/organisations/${id}`, environment.variables.WEB_ORIGINS[0]).href;
      const test = {
        organisation: { id, name: organisationName },
        destination: { id: destination.id, name: destination.name },
        link
      };
      try {
        await sendTestAlert(target, test, environment.mail);
        return c.json({ delivered: true, error: null }, 200);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return c.json({ delivered: false, error: message }, 200);
      }
    }
  )
  .get(
    '/incidents',
    describeRoute({
      operationId: 'organisations.alerts.incidents.list',
      ...operationVersion(1),
      summary: "List an organisation's incidents",
      description:
        "Newest first: those `open`, and those `resolved` in the last week. Each is one subject failing of itself (`kind` and `name` as `organisations.status.get` names it), the `networkId` it is on, if any, why (`reasons`, kept from when it was last failing once it has resolved), what it `affects`, and when it opened and resolved. Something that has been failing for less than a minute isn't one yet.",
      responses: {
        200: { description: 'The incidents' },
        400: invalidRequest,
        401: unauthenticated,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    async c => {
      const { id } = c.req.valid('param');
      const environment = useEnvironment();
      const since = new Date(environment.clock() - RESOLVED_LISTED_MS);
      const incidents = await transaction(() => listAlertIncidents(id, since));
      c.header('Cache-Control', 'no-store');
      return c.json({ incidents }, 200);
    }
  );
