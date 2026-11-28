import { errorResponse } from '@conservationtv/versioned-api/server';

// Gatekeeper's descriptions of the family's shared failure responses.
export { operationVersion, strictJsonBody, validator, versionMismatch } from '@conservationtv/versioned-api/server';

export const invalidRequest = errorResponse('The request or its grant is malformed');
export const unauthorized = errorResponse('The consumer token is missing or invalid');
export const forbidden = errorResponse('The requested endpoint cannot be admitted');
export const unavailable = errorResponse('A dependency required to decide the request is unavailable');
export const quotaExceeded = errorResponse(
  'The requested endpoint cannot be admitted (`invalid_endpoint_id`), or the organisation is over a quota (`quota_exceeded`)'
);
export const busy = errorResponse(
  'Every relay is at its hard budget (`relay_busy`, retry after `Retry-After` seconds), or a dependency is unavailable'
);
export const notFound = errorResponse('There is nothing here by that name');
export const accessDenied = errorResponse('Cloudflare Access has not admitted the request');
export const conflict = errorResponse('Another consumer already holds that token');
