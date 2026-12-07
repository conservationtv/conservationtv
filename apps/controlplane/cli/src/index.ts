import {
  type Authenticate,
  bearer,
  HttpError,
  HandshakeError,
  OperationVersionChangedError,
  OperationVersionUnavailableError,
  Client
} from '@conservationtv/controlplane-sdk';
import { Cli } from 'incur';
import { buildCli } from './generated/incur-builder.gen.js';

const cli = Cli.create('gatekeeper', {
  description: 'A generated version-aware client for the conservation.stream control plane',
  format: 'json'
});
cli.use(async (context, next) => {
  try {
    await next();
  } catch (error) {
    if (error instanceof OperationVersionUnavailableError || error instanceof OperationVersionChangedError) {
      return context.error({ code: 'OPERATION_VERSION_UNAVAILABLE', message: error.message });
    }
    if (error instanceof HandshakeError) return context.error({ code: 'HANDSHAKE_FAILED', message: error.message });
    if (error instanceof HttpError) return context.error({ code: error.code ?? error.name, message: error.message });
    if (error instanceof Error) return context.error({ code: 'REQUEST_FAILED', message: error.message });
    throw error;
  }
});
// GATEKEEPER_TOKEN is the environment's consumer token, which `grants exchange` and the consumer-scoped operations
// require. The `admin` operations are behind Cloudflare Access: GATEKEEPER_ACCESS_CLIENT_ID and
// GATEKEEPER_ACCESS_CLIENT_SECRET are an Access service token's, sent as Access expects them (a local gatekeeper needs
// neither, acting as its development administrator).
const token = process.env.GATEKEEPER_TOKEN;
const accessClientId = process.env.GATEKEEPER_ACCESS_CLIENT_ID;
const accessClientSecret = process.env.GATEKEEPER_ACCESS_CLIENT_SECRET;
const consumer = token === undefined ? undefined : bearer(token);
const auth: Authenticate = async request => {
  const authenticated = consumer === undefined ? request : await consumer(request);
  if (accessClientId !== undefined && accessClientSecret !== undefined) {
    authenticated.headers.set('cf-access-client-id', accessClientId);
    authenticated.headers.set('cf-access-client-secret', accessClientSecret);
  }
  return authenticated;
};
const client = () => new Client({ baseUrl: process.env.GATEKEEPER_URL ?? 'http://localhost:6422', auth });
await buildCli(cli, client).serve();
