import type { ContentfulStatusCode } from 'hono/utils/http-status';

interface ErrorCategory {
  status: ContentfulStatusCode;
  description: string;
}

/**
 * Failure categories and their fixed public descriptions. Malformed requests are the common handler's
 * `invalid_request`.
 */
const categories = {
  invalid_token: { status: 401, description: 'The consumer credential is missing or invalid.' },
  access_denied: { status: 401, description: 'Cloudflare Access has not admitted this request.' },
  invalid_endpoint_id: { status: 403, description: 'The requested endpoint cannot be admitted.' },
  quota_exceeded: { status: 403, description: 'The organisation is over one of its quotas.' },
  not_found: { status: 404, description: 'There is nothing here by that name.' },
  conflict: { status: 409, description: 'That conflicts with what is already there.' },
  relay_busy: { status: 503, description: 'Every relay is at its limit. Retry after the time given.' },
  relay_unavailable: { status: 503, description: 'A dependency required to issue relay credentials is unavailable.' }
} satisfies Record<string, ErrorCategory>;

export type GatekeeperErrorCode = keyof typeof categories;

interface GatekeeperErrorOptions extends ErrorOptions {
  /** Seconds the caller should wait before asking again, sent as `Retry-After`. */
  retryAfter?: number;
}

/** A refused request. The code is public; anything diagnostic belongs in `cause`, which is only logged. */
export class GatekeeperError extends Error {
  readonly status: ContentfulStatusCode;
  readonly retryAfter: number | undefined;

  constructor(
    readonly code: GatekeeperErrorCode,
    options?: GatekeeperErrorOptions
  ) {
    super(categories[code].description, options);
    this.name = 'GatekeeperError';
    this.status = categories[code].status;
    this.retryAfter = options?.retryAfter;
  }
}
