import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { z } from 'zod';
import { decisions } from '../db/schema.ts';
import { transaction, useDB } from '../db/transaction.ts';
import { useEnvironment } from '../env/env.ts';
import { ApiFailure } from '../errors.ts';
import { requireDevice, useDevice } from '../middleware/device.ts';
import { requirePrincipal } from '../middleware/principal.ts';
import { getOrganisation } from '../services/organisations.ts';
import {
  invalidRequest,
  invalidSignature,
  notFound,
  operationVersion,
  unauthenticated,
  unavailable,
  validator,
  versionMismatch,
  webSocket
} from './openapi.ts';

const OrganisationParamsSchema = z.object({ id: z.uuid().describe('The organisation.') });
export type OrganisationParams = z.output<typeof OrganisationParamsSchema>;

// The organisation's controller (src/control/host.ts), as members and agents reach it: who is answering it, which
// device holds each piece of work and why, and a WebSocket each to hear from it. Following is versionless: it is a
// WebSocket, which the SDK gives the address of (`webSocket`).

/** The last decision for each network and output the caller can see, newest first within each. */
async function latestDecisions(organisationId: string) {
  const db = useDB();
  return db
    .selectDistinctOn([decisions.subjectId], {
      kind: decisions.kind,
      subjectId: decisions.subjectId,
      deviceId: decisions.deviceId,
      previousDeviceId: decisions.previousDeviceId,
      cause: decisions.cause,
      detail: decisions.detail,
      decidedAt: decisions.decidedAt
    })
    .from(decisions)
    .where(eq(decisions.organisationId, organisationId))
    .orderBy(decisions.subjectId, desc(decisions.decidedAt), desc(decisions.id));
}

/** Refuse an organisation the caller cannot see (`not_found`). */
async function requireOrganisation(organisationId: string) {
  const organisation = await transaction(() => getOrganisation(organisationId));
  if (!organisation) throw new ApiFailure('not_found');
}

/** The request as the controller takes it: the same upgrade, at the path that says whose socket it is. */
function handed(request: Request, path: string): Request {
  return new Request(new URL(path, 'https://control.internal'), request);
}

export const control = new Hono()
  .get(
    '/',
    describeRoute({
      operationId: 'organisations.controller.get',
      ...operationVersion(1),
      summary: "Read who holds an organisation's work, and why",
      description:
        "Members: what the organisation's controller has decided. `agents` has each agent with whether it is answering the controller (`attending`: heard within the last 10 s) and how long since it was (`quietSeconds`, null for one not heard since the controller could have). `decisions` has the last decision for each network (`kind` `network`, the network as `subjectId`: which agent is its active one) and each output (`output`: which agent runs it): who holds it (`deviceId`, null for nobody), who did before (`previousDeviceId`), when (`decidedAt`) and why (`cause`): `quiet` when the controller moved it to a standby because its holder had stopped answering, with `detail` saying for how long, and `command` when someone changed it.",
      responses: {
        200: { description: 'The agents and decisions' },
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
      await requireOrganisation(id);
      const latest = await transaction(() => latestDecisions(id));
      const environment = useEnvironment();
      const controller = environment.controllers.get(id);
      const agents = await controller.attendance();
      c.header('Cache-Control', 'no-store');
      return c.json({ agents, decisions: latest }, 200);
    }
  )
  .get(
    '/follow',
    describeRoute({
      operationId: 'organisations.controller.follow',
      ...webSocket(),
      summary: "Follow an organisation's controller",
      description:
        'Members: a WebSocket, sent `{"type":"changed"}` whenever a decision is made, the organisation\'s configuration changes, an agent starts or stops answering, or a subject\'s health, activity or freshness changes. It carries nothing else: read what changed (`organisations.controller.get`, `organisations.topology.get`, `organisations.status.get`). A follower may send the text `watch` every 15 s or so, on which the controller notices agents that have gone; `ping` is answered `pong`.',
      responses: {
        101: { description: 'Following the controller' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        426: { description: 'The request is not a WebSocket handshake' },
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    async c => {
      const { id } = c.req.valid('param');
      if (c.req.header('Upgrade') !== 'websocket') return c.text('Expected a WebSocket', 426);
      await requireOrganisation(id);
      const environment = useEnvironment();
      const controller = environment.controllers.get(id);
      return controller.fetch(handed(c.req.raw, '/watch'));
    }
  );

export const deviceControl = new Hono().get(
  '/',
  describeRoute({
    operationId: 'deviceController.follow',
    ...webSocket(),
    summary: "Attend the signing agent's organisation's controller",
    description:
      'A WebSocket an agent keeps open for as long as it runs, and is heard on every 3 s: it sends the text `ping`, or `watch` when it is told to, and is answered `pong`. An agent unheard for 10 s is taken as gone, and a standby takes over its work; one unheard for 30 s has what it reported of health ended, as of when it was last heard. It is sent `{"type":"role","watch":true|false,"tick":<seconds>}` when it connects and whenever that changes: `watch` is whether it stands by for anything, and so sends `watch` every time; `tick` is how often it otherwise sends `watch` in place of a `ping`, which is the controller\'s clock. It is sent `{"type":"configuration"}` whenever it should ask for its configuration at once (`deviceConfiguration.get`), which it also does whenever the socket opens, and otherwise only every few minutes.',
    responses: {
      101: { description: 'Attending' },
      401: invalidSignature,
      426: { description: 'The request is not a WebSocket handshake' },
      503: unavailable
    }
  }),
  requireDevice,
  async c => {
    if (c.req.header('Upgrade') !== 'websocket') return c.text('Expected a WebSocket', 426);
    const device = useDevice();
    if (device.kind !== 'agent') throw new ApiFailure('forbidden');
    const environment = useEnvironment();
    const controller = environment.controllers.get(device.organisationId);
    return controller.fetch(handed(c.req.raw, `/agent/${device.id}`));
  }
);
