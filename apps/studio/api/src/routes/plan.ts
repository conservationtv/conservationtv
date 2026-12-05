import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { catalogue } from '@conservationtv/rules';
import { z } from 'zod';
import { transaction, trustedTransaction } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import { requirePrincipal } from '../middleware/principal.ts';
import { agentPlans } from '../plan/duties.ts';
import { loadFacts, loadOrigin } from '../plan/load.ts';
import { plan } from '../plan/plan.ts';
import { proposeDelivery, proposeStream, type DeliveryProposal, type StreamProposal } from '../plan/propose.ts';
import { planGateways, routes } from '../plan/routes.ts';
import { STUDIO_RULES } from '../rules.ts';
import { getOrganisation } from '../services/organisations.ts';
import { GatewayIdSchema } from './gateways.ts';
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

// An organisation's plan (src/plan): every movement of every signal, who carries and who watches each, and why each
// one that cannot run cannot; how each reader reads each stream, or why it cannot; and each gateway as the plan reads
// it. Derived whenever it is asked for, from the topology alone, so what a member is shown is what its agents are
// told. Members read it, as they read the topology it is made from: it holds no secret.

/** The organisation's plan, for a caller who can see the organisation: read whole by trusted code, as an agent's is. */
async function readPlan(organisationId: string) {
  const organisation = await transaction(() => getOrganisation(organisationId));
  if (!organisation) throw new ApiFailure('not_found');
  return trustedTransaction(
    async () => {
      const { facts } = await loadFacts(organisationId);
      const planned = plan(facts);
      return { ...planned, routes: routes(facts), gateways: planGateways(facts), agents: agentPlans(planned, facts) };
    },
    { name: 'plan.get' }
  );
}

/** The gateways a stream is asked to go to: none by default, and no more than a stream could sensibly have. */
export const ProposedGatewaysSchema = z
  .array(GatewayIdSchema)
  .max(20)
  .default([])
  .describe('The gateways to deliver it to, in the order chosen: one that is not there is left out.');
export type ProposedGateways = z.output<typeof ProposedGatewaysSchema>;

const StreamAskSchema = z.strictObject({
  sourceDeviceId: z
    .uuid()
    .nullable()
    .default(null)
    .describe('The camera the stream would come from: null for one published to.'),
  gatewayIds: ProposedGatewaysSchema,
  publisherDeviceId: z
    .uuid()
    .nullable()
    .default(null)
    .describe(
      'The device a stream that is published to would be published by: null for whoever is given what to send to.'
    )
});
export type StreamAsk = z.output<typeof StreamAskSchema>;

/**
 * What a stream asked for would be made with, and how the plan would move it, from the organisation's topology as it
 * stands: read whole by trusted code, as its plan is. For whoever asks: a caller that cannot see the organisation is
 * answered by the route that calls this, or by the write it makes after.
 */
export function proposeFor(organisationId: string, ask: StreamAsk): Promise<StreamProposal> {
  return trustedTransaction(
    async () => {
      const { facts } = await loadFacts(organisationId);
      const origin = await loadOrigin(organisationId, ask.sourceDeviceId);
      return proposeStream(facts, { origin, gatewayIds: ask.gatewayIds, publisherDeviceId: ask.publisherDeviceId });
    },
    { name: 'plan.propose' }
  );
}

/** A proposal, for a caller who can see the organisation. */
async function readProposal(organisationId: string, ask: StreamAsk) {
  const organisation = await transaction(() => getOrganisation(organisationId));
  if (!organisation) throw new ApiFailure('not_found');
  return proposeFor(organisationId, ask);
}

const DeliveryAskSchema = z.strictObject({
  streamId: z.uuid().describe('The stream the delivery is of.'),
  exposureId: z.uuid().nullable().default(null).describe('The exposure to change: null for one to make.'),
  gatewayId: GatewayIdSchema.describe(
    'The gateway a new delivery would go to. An exposure that is there stays at the gateway it was made at.'
  ),
  upstreamExposureId: z
    .uuid()
    .nullable()
    .default(null)
    .describe('The exposure of the same stream it would be fed by: null for the stream’s source.'),
  publisherDeviceId: z
    .uuid()
    .nullable()
    .default(null)
    .describe('The device that would be pinned to send it: null for whoever the plan chooses.')
});
export type DeliveryAsk = z.output<typeof DeliveryAskSchema>;

/** A delivery's proposal, for a caller who can see the organisation: `not_found` for a stream or exposure not there. */
async function readDeliveryProposal(organisationId: string, ask: DeliveryAsk): Promise<DeliveryProposal> {
  const organisation = await transaction(() => getOrganisation(organisationId));
  if (!organisation) throw new ApiFailure('not_found');
  const proposal = await trustedTransaction(
    async () => {
      const { facts } = await loadFacts(organisationId);
      return proposeDelivery(facts, {
        streamId: ask.streamId,
        deliveryId: ask.exposureId,
        gatewayId: ask.gatewayId,
        feedDeliveryId: ask.upstreamExposureId,
        pinnedDeviceId: ask.publisherDeviceId
      });
    },
    { name: 'plan.deliveries.propose' }
  );
  if (proposal === undefined) throw new ApiFailure('not_found');
  return proposal;
}

/**
 * The rules, apart from any organisation's plan: mounted at `/plan/rules`. They are the same for everyone, and say
 * nothing of anyone's topology.
 */
export const rules = new Hono().get(
  '/',
  describeRoute({
    operationId: 'plan.rules.list',
    ...operationVersion(1),
    summary: 'List the rules the studio decides by',
    description:
      "Anyone signed in. Every rule a plan is made of (`organisations.plan.get`), and those a show is operated by (`show.use`: what may be added, swapped or take over), by ID: what it decides (`title`), how (`description`), and what it takes and gives, as JSON Schema (`input`, `output`). A leg's `decisions` name these: each is the rule's `id` and what it gave. The list is the code's own: a rule is declared with its description and schemas, runs only on what its input schema allows, and gives only what its output schema allows.",
    responses: {
      200: { description: 'The rules' },
      401: unauthenticated,
      412: versionMismatch
    }
  }),
  requirePrincipal,
  c => c.json({ rules: catalogue(STUDIO_RULES) }, 200)
);

export default new Hono()
  .post(
    '/proposals',
    describeRoute({
      operationId: 'organisations.plan.propose',
      ...operationVersion(1),
      summary: 'Propose a stream',
      description:
        "Members: what a stream would be made with, were it made now, and how the plan would move it. Nothing is written. Given where it would come from (`sourceDeviceId`, a camera, or null for one published to) and the gateways it would go to, `deliveries` is what `organisations.streams.create` makes for the same ask, in the order it makes them: a delivery at a gateway an agent of the organisation runs on a network is fed by the stream's origin; any other is fed by the first of those, if there is one, which that gateway's agent sends on, and otherwise by the origin, a camera's pinned to the active agent of the camera's network, the only device placed to pull it. A gateway that holds one signal is fed by the origin and never pinned. `publisherDeviceId` is pinned to the deliveries a published stream's origin feeds, but one at a gateway that holds one signal. `legs` is the plan's leg into each (`organisations.plan.get`), each named by its gateway's ID: who would carry and watch it, or why it could not run. `refusal` is how `organisations.streams.create` would refuse the same ask, for the first delivery with a permanent reason against it: null when the stream would be made.",
      responses: {
        200: { description: 'The proposal' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    validator('json', StreamAskSchema),
    async c => {
      const { id } = c.req.valid('param');
      const proposal = await readProposal(id, c.req.valid('json'));
      c.header('Cache-Control', 'no-store');
      return c.json(proposal, 200);
    }
  )
  .post(
    '/proposals/deliveries',
    describeRoute({
      operationId: 'organisations.plan.deliveries.propose',
      ...operationVersion(1),
      summary: 'Propose a delivery',
      description:
        "Members: how the plan would move one delivery of a stream, were it made (`exposureId` null) or changed in what feeds it and who is pinned to it, beside everything the organisation has. Nothing is written. `leg` is the plan's leg into it (`organisations.plan.get`), named `proposed` for one not made yet: who would send it and report on it, or each reason it could not run, each `permanent` or not. `refusal` is how `organisations.streams.exposures.create` or `update` would refuse the same ask (`delivery.refusal`, `plan.rules.list`), null when it would be made: a write is refused for a permanent reason alone, by the rules this is answered by, so what is shown here is what the write does. An upstream that would lead back to the exposure is refused by the write alone (`exposure_cycle`).",
      responses: {
        200: { description: 'The proposal' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    validator('json', DeliveryAskSchema),
    async c => {
      const { id } = c.req.valid('param');
      const proposal = await readDeliveryProposal(id, c.req.valid('json'));
      c.header('Cache-Control', 'no-store');
      return c.json(proposal, 200);
    }
  )
  .get(
    '/',
    describeRoute({
      operationId: 'organisations.plan.get',
      ...operationVersion(1),
      summary: "Read an organisation's plan",
      description:
        "Members: how every signal of the organisation moves, as its agents are told it. `legs` has one for each delivery of each stream (an exposure), then each output's previews and enabled forwards, each named by the delivery it arrives as (`id`): the `signal` (a stream, or an output's programme), where it starts (`from`: a camera, a publisher, another delivery, or the programme), the gateway it arrives at, who moves it (`carrier`: an agent, another device, or someone outside the organisation who is given what to send to; null when nobody is placed to), the agent running the gateway it arrives at (`hostAgentId`) and whether it is served from there (`held`), the protocols that gateway is published to by (`accepts`), whether anything in the topology stops it (`runs`, with `reasons`), and who reports whether it arrives (`observer`). `routes` says, for each stream and each reader (a member's browser, and each output that has an agent), the delivery it would read and by which protocol were every delivery healthy, or why it can read none. `gateways` is each gateway as the plan reads it. `agents` is each agent's part of it: the gateway it runs, its `duties` (for each delivery that is its business, whether it holds it at its own gateway or sends it on, and what it takes it from), the programmes it carries, the cameras it probes and the deliveries it reports on, said without naming what an agent runs to do any of it. `revision` is a digest of the legs: the same while the topology makes the same plan. Nothing here is observed: whether a leg that runs is arriving is its subject's state (`organisations.subjects.states.list`).",
      responses: {
        200: { description: 'The plan' },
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
      const planned = await readPlan(id);
      c.header('Cache-Control', 'no-store');
      return c.json(planned, 200);
    }
  );
