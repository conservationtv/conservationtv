import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { transaction, trustedTransaction } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import { requirePrincipal } from '../middleware/principal.ts';
import { loadFacts } from '../plan/load.ts';
import { plan } from '../plan/plan.ts';
import { planGateways, routes } from '../plan/routes.ts';
import { getOrganisation } from '../services/organisations.ts';
import { notFound, operationVersion, unauthenticated, unavailable, validator, versionMismatch } from './openapi.ts';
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
      return { ...plan(facts), routes: routes(facts), gateways: planGateways(facts) };
    },
    { name: 'plan.get' }
  );
}

export default new Hono().get(
  '/',
  describeRoute({
    operationId: 'organisations.plan.get',
    ...operationVersion(1),
    summary: "Read an organisation's plan",
    description:
      "Members: how every signal of the organisation moves, as its agents are told it. `legs` has one for each delivery of each stream (an exposure), then each output's previews and enabled forwards, each named by the delivery it arrives as (`id`): the `signal` (a stream, or an output's programme), where it starts (`from`: a camera, a publisher, another delivery, or the programme), the gateway it arrives at, who moves it (`carrier`: an agent, another device, or someone outside the organisation who is given what to send to; null when nobody is placed to), the agent running the gateway it arrives at (`hostAgentId`) and whether it is served from there (`held`), the protocols that gateway is published to by (`accepts`), whether anything in the topology stops it (`runs`, with `reasons`), and who reports whether it arrives (`observer`). `routes` says, for each stream and each reader (a member's browser, and each output that has an agent), the delivery it would read and by which protocol were every delivery healthy, or why it can read none. `gateways` is each gateway as the plan reads it. `revision` is a digest of the legs: the same while the topology makes the same plan. Nothing here is observed: whether a leg that runs is arriving is its subject's state (`organisations.subjects.states.list`).",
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
