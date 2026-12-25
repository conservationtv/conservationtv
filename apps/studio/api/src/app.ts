import {
  OPERATION_MANIFEST_PATH,
  OperationRouter,
  PUBLISHED_DOCUMENT_PATH,
  type OperationRun,
  type SelectedOperation
} from '@conservationtv/versioned-api/server';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { describeRoute } from 'hono-openapi';
import { handleError, handleNotFound } from './middleware/errors.ts';
import { requireDevice } from './middleware/device.ts';
import { requirePrincipal } from './middleware/principal.ts';
import { declaredRequirement } from './permissions/requirement.ts';
import { recordOperation, recordRequest } from './requests/record.ts';
import { traceOperation, traceRequest } from './tracing/trace.ts';
import account from './routes/account.ts';
import agents from './routes/agents.ts';
import browsers from './routes/browsers.ts';
import cameras from './routes/cameras.ts';
import channelCallbacks from './routes/channel-callbacks.ts';
import channels from './routes/channels.ts';
import chatCommands from './routes/chat-commands.ts';
import chatUses from './routes/chat-uses.ts';
import deviceAddresses from './routes/device-addresses.ts';
import deviceConfiguration from './routes/device-configuration.ts';
import devices from './routes/devices.ts';
import gatewayEndpoints from './routes/gateway-endpoints.ts';
import gateways from './routes/gateways.ts';
import health from './routes/health.ts';
import invitations from './routes/invitations.ts';
import irohSessions from './routes/iroh-sessions.ts';
import networks from './routes/networks.ts';
import organisations from './routes/organisations.ts';
import reports from './routes/reports.ts';
import outputs from './routes/outputs.ts';
import access from './routes/access.ts';
import shows from './routes/shows.ts';
import standardChatCommands from './routes/standard-chat-commands.ts';
import streams from './routes/streams.ts';
import plan, { rules as planRules } from './routes/plan.ts';
import status from './routes/status.ts';
import { control, deviceControl } from './routes/control.ts';
import subjects from './routes/subjects.ts';
import topology from './routes/topology.ts';
import whoami from './routes/whoami.ts';
import { SHOW_BUNDLE_PATH } from './shows/broadcast.ts';
import { FRAME_ROUTE, frameFileHash, frameKey } from './shows/frames.ts';
import { EMAIL_ASSETS_PATH } from './email/mailer.ts';
import { useEnvironment } from './env/env.ts';

/**
 * The requested file from the Worker's static assets (contracts/): the operation manifest, the published OpenAPI
 * document, the show's bundle, or the emails' images. The asset server answers `If-None-Match` itself with its own entity tag, so an unchanged file is a 304 with
 * no body. Copied into a new Response so the CORS middleware can add its headers.
 */
const serveStaticAsset = async (c: Context) => {
  const environment = useEnvironment();
  const asset = await environment.assets.fetch(new Request(c.req.url, { headers: c.req.raw.headers }));
  return new Response(asset.body, asset);
};

/** A UUID, as an organisation's ID in a frame's address. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * A show's own frame (src/shows/frames.ts), from the media bucket, for the targets of the show's base, which fetch
 * assets with no session. Its address is its picture's hash, so it is cached for good; nothing else is served here.
 */
const serveFrame = async (c: Context) => {
  const organisationId = c.req.param('organisationId') ?? '';
  const hash = frameFileHash(c.req.param('file') ?? '');
  if (!UUID.test(organisationId) || hash === undefined) return handleNotFound(c);
  const environment = useEnvironment();
  const stored = await environment.media.get(frameKey(organisationId, hash));
  if (stored === null) return handleNotFound(c);
  c.header('Content-Type', 'image/png');
  c.header('Cache-Control', 'public, max-age=31536000, immutable');
  return c.body(stored.body, 200);
};

/** Each operation the router selects: noted on the request's record, then run in a span of its own (src/tracing/). */
function aroundOperation(c: Context, selected: SelectedOperation, run: OperationRun) {
  recordOperation(selected);
  return traceOperation(c, selected.operation.operationId, run);
}

export const operationRouter = new OperationRouter({ aroundOperation });

const app = new Hono({ router: operationRouter })
  // What each request did (src/requests/record.ts), from before anything else runs, and its span named by its route
  // once it has been handled (src/tracing/).
  .use(recordRequest)
  .use(traceRequest)
  // The studio web app calls with its session cookie, so its origins are allowed explicitly, never `*`.
  .use(
    cors({
      origin: origin => {
        const environment = useEnvironment();
        return environment.variables.WEB_ORIGINS.includes(origin) ? origin : null;
      },
      credentials: true,
      // The signature fields are a browser acting as its own device (`irohSessions.create`), before it dials an agent.
      allowHeaders: [
        'Authorization',
        'Content-Type',
        'Operation-Version',
        'Content-Digest',
        'Signature',
        'Signature-Input'
      ],
      exposeHeaders: ['Operation-Version'],
      // Two hours, the longest Chromium keeps a preflight's answer. For as long, a browser may still send requests from
      // an origin since removed, though its pages cannot read the answers.
      maxAge: 7200
    })
  )
  .route('/', health)
  // Better Auth's own routes (sign-in codes, passkeys, sessions) are its contract, not this API's.
  .on(['GET', 'POST'], '/auth/*', describeRoute({ hide: true }), async c => {
    const environment = useEnvironment();
    const auth = await environment.auth();
    return auth.handler(c.req.raw);
  })
  .route('/account', account)
  .route('/organisations', organisations)
  // The stream topology each organisation owns, and what its agents report about it.
  .route('/organisations/:id/networks', networks)
  .route('/organisations/:id/devices', devices)
  .route('/organisations/:id/cameras', cameras)
  .route('/organisations/:id/browser', browsers)
  .route('/organisations/:id/agents', agents)
  .route('/organisations/:id/gateways', gateways)
  .route('/organisations/:id/streams', streams)
  .route('/organisations/:id/subjects', subjects)
  .route('/organisations/:id/topology', topology)
  .route('/organisations/:id/plan', plan)
  .route('/plan/rules', planRules)
  .route('/organisations/:id/status', status)
  // Who holds each piece of work and why, and the socket each agent is heard on (src/control/host.ts).
  .route('/organisations/:id/controller', control)
  .route('/device-controller', deviceControl)
  // What the caller may do there, read once by a client and checked from then on (src/permissions/).
  .route('/organisations/:id/access', access)
  // What is on screen, each show followed over a WebSocket rather than called, and the outputs that send it out.
  .route('/organisations/:id/shows', shows)
  .route('/organisations/:id/outputs', outputs)
  // Where the shows go out to, and Twitch's return from connecting one (a browser navigation).
  .route('/organisations/:id/channels', channels)
  .route('/organisations/:id/chat-commands', chatCommands)
  .route('/organisations/:id/standard-chat-commands', standardChatCommands)
  .route('/organisations/:id/chat-uses', chatUses)
  .route('/channels', channelCallbacks)
  .route('/invitations', invitations)
  // Signed by agents rather than signed in: no session.
  .route('/reports', reports)
  .route('/iroh-sessions', irohSessions)
  .route('/device-configuration', deviceConfiguration)
  .route('/device-addresses', deviceAddresses)
  .route('/gateway-endpoints', gatewayEndpoints)
  // Fetched by gateways, with no session.
  .route('/whoami', whoami)
  .get(OPERATION_MANIFEST_PATH, describeRoute({ hide: true }), serveStaticAsset)
  .get(PUBLISHED_DOCUMENT_PATH, describeRoute({ hide: true }), serveStaticAsset)
  // The show's bundle (`pnpm bundle:show`, packages/shows): the frame page OBS and the studio open, and the fonts the
  // show is set in, which the studio web app fetches cross-origin.
  // A show's own frames, which its base names among its assets, beside the bundle's.
  .get(FRAME_ROUTE, describeRoute({ hide: true }), serveFrame)
  .get(`${SHOW_BUNDLE_PATH}*`, describeRoute({ hide: true }), serveStaticAsset)
  // The emails' images (`pnpm bundle:email`, packages/email), which mail clients load by absolute URL.
  .get(`${EMAIL_ASSETS_PATH}*`, describeRoute({ hide: true }), serveStaticAsset)
  .notFound(handleNotFound)
  .onError(handleError);

// An operation's requirement is checked by the middleware that authenticates its caller (src/permissions/enforce.ts),
// so one that requires permissions without authenticating would never be checked: refuse to start instead.
for (const operation of operationRouter.operations) {
  if (!declaredRequirement(operation)) continue;
  const authenticated = operation.routes.some(
    route => route.handler === requirePrincipal || route.handler === requireDevice
  );
  if (!authenticated)
    throw new Error(
      `${operation.operationId} requires permissions but authenticates with neither requirePrincipal nor requireDevice`
    );
}

export default app;
