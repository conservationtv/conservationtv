import { Hono, type Context } from 'hono';
import { describeRoute } from 'hono-openapi';
import document from '../contracts/openapi.json' with { type: 'json' };
import manifest from '../contracts/operations.json' with { type: 'json' };
import { requireAdministrator } from './admin/access.ts';
import { useEnvironment } from './env/env.ts';
import { handleError, handleNotFound } from './middleware/errors.ts';
import admin from './routes/admin.ts';
import grants from './routes/grants.ts';
import health from './routes/health.ts';
import relays from './routes/relays.ts';
import tenants from './routes/tenants.ts';
import {
  OPERATION_MANIFEST_PATH,
  OperationRouter,
  PUBLISHED_DOCUMENT_PATH,
  servePublishedDocument
} from '@conservationtv/versioned-api/server';

export const operationRouter = new OperationRouter();

/** The admin UI's page, which its client-side router takes from there. */
const ADMIN_INDEX = '/admin/index.html';

/**
 * The admin UI (apps/controlplane/admin), built into the Worker's static assets beneath /admin/. Only administrators
 * are served it, as Access already requires: a path that isn't a file is the UI's page, for its router.
 */
async function serveAdmin(c: Context) {
  const { assets } = useEnvironment();
  if (assets === undefined) return handleNotFound(c);
  const url = new URL(c.req.url);
  if (url.pathname.startsWith('/admin/api/')) return handleNotFound(c);
  const asset = url.pathname.endsWith('/') ? undefined : await assets.fetch(new Request(url, c.req.raw));
  if (asset !== undefined && asset.status !== 404) return asset;
  return assets.fetch(new Request(new URL(ADMIN_INDEX, url), { headers: c.req.raw.headers }));
}

const app = new Hono({ router: operationRouter })
  .route('/', health)
  .route('/grants', grants)
  .route('/', tenants)
  .route('/', relays)
  .route('/admin/api', admin)
  .get('/admin', describeRoute({ hide: true }), c => c.redirect('/admin/', 308))
  .get('/admin/*', describeRoute({ hide: true }), requireAdministrator, serveAdmin)
  .get(OPERATION_MANIFEST_PATH, describeRoute({ hide: true }), servePublishedDocument(manifest))
  .get(PUBLISHED_DOCUMENT_PATH, describeRoute({ hide: true }), servePublishedDocument(document))
  .notFound(handleNotFound)
  .onError(handleError);

export default app;
