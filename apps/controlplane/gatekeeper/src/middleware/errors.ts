import { apiError, createErrorHandler } from '@conservationtv/versioned-api/server';
import { GatekeeperError } from '../errors.ts';

export { handleNotFound } from '@conservationtv/versioned-api/server';

/** Rejections are logged with their private cause; the common handler renders routing, version and validation failures. */
export const handleError = createErrorHandler((error, c) => {
  if (!(error instanceof GatekeeperError)) return undefined;
  console.warn(JSON.stringify({ event: 'request_rejected', code: error.code, cause: String(error.cause ?? '') }));
  const headers: Record<string, string> =
    error.retryAfter === undefined ? {} : { 'Retry-After': String(error.retryAfter) };
  return apiError(c, error.code, error.message, error.status, headers);
});
