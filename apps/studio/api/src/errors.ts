import type { ContentfulStatusCode } from 'hono/utils/http-status';

interface ErrorCategory {
  status: ContentfulStatusCode;
  description: string;
}

/** Failure categories and their fixed public descriptions. Diagnostics belong in `cause`, which is only logged. */
const categories = {
  unauthenticated: { status: 401, description: 'Sign in to use this operation.' },
  forbidden: { status: 403, description: 'Your access does not allow this operation.' },
  not_found: { status: 404, description: 'The resource does not exist or is not visible to you.' },
  account_not_found: { status: 404, description: 'The invited account does not exist.' },
  invalid_invitation_code: { status: 403, description: 'The invitation code is not valid.' },
  already_member: { status: 409, description: 'That account is already a member of the organisation.' },
  already_invited: { status: 409, description: 'That recipient already has an open invitation to the organisation.' },
  invitation_expired: { status: 410, description: 'The invitation has expired.' },
  last_admin: { status: 409, description: 'An organisation must keep at least one administrator.' },
  in_use: { status: 409, description: 'The resource is still used by another resource.' },
  conflict: { status: 409, description: 'The change conflicts with the current state of the resource.' },
  invalid_reference: {
    status: 422,
    description: 'A referenced resource does not exist, is not visible to you, or belongs to another organisation.'
  },
  unsupported_protocol: { status: 422, description: 'The gateway is not read or published by that protocol.' },
  no_delivery: {
    status: 422,
    description: 'Nothing delivers the stream where you can read it, by any protocol you named.'
  },
  no_ingest: {
    status: 422,
    description: 'No gateway takes the stream where you are publishing from, by any protocol you named.'
  },
  not_pushed: {
    status: 409,
    description: 'The stream comes from a source of its own: only a stream with none is published to.'
  },
  // Only the operation versions that name renditions refuse one (src/topology/renditions.ts).
  rendition_not_offered: { status: 422, description: 'The exposure does not offer that rendition.' },
  invalid_settings: {
    status: 422,
    description: 'The settings are not what a gateway of that kind is registered with.'
  },
  immutable: {
    status: 422,
    description: 'That is what the resource was made as, and cannot be changed: remove it and make another.'
  },
  unsupported_delivery: { status: 422, description: 'That gateway does not take a delivery like that.' },
  sizes_not_carried: {
    status: 422,
    description: 'That gateway carries one picture: only a gateway published to by MoQ carries smaller sizes beside it.'
  },
  exposure_cycle: { status: 409, description: 'The upstream exposure would lead back to this exposure.' },
  invalid_report: { status: 400, description: 'The report batch has a report observed in the future.' },
  invalid_signature: { status: 401, description: 'The request signature could not be verified.' },
  batch_too_large: { status: 413, description: 'The report batch is too large.' },
  database_unavailable: { status: 503, description: 'The database is unavailable.' },
  relay_unavailable: { status: 503, description: 'The relay cannot admit the device right now.' },
  unsupported_gateway: { status: 422, description: 'Connections to that gateway are not made through this API.' },
  gateway_unavailable: { status: 503, description: 'The gateway cannot be connected to right now.' },
  channel_unavailable: { status: 503, description: 'The channel cannot be reached right now.' },
  unsupported_channel: { status: 422, description: 'That channel publishes no stats through this API.' },
  camera_unavailable: { status: 503, description: 'No connector can control the camera right now.' },
  invalid_receipt: {
    status: 400,
    description: 'The receipt is not valid: forged, lapsed, or for another use or device.'
  },
  browser_required: { status: 409, description: 'This session has no browser device in the organisation yet.' }
} satisfies Record<string, ErrorCategory>;

export type ApiFailureCode = keyof typeof categories;

export class ApiFailure extends Error {
  readonly status: ContentfulStatusCode;

  constructor(
    readonly code: ApiFailureCode,
    options?: ErrorOptions
  ) {
    super(categories[code].description, options);
    this.name = 'ApiFailure';
    this.status = categories[code].status;
  }
}
