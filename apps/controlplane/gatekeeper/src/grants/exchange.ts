import { useEnvironment } from '../env/env.ts';
import { GatekeeperError } from '../errors.ts';
import type { Grant } from './grant.ts';
import { type GrantExchangeResult, issueCredentials, type IssueOptions } from './issue.ts';

/**
 * Exchange the consumer's grant for relay credentials. The consumer is trusted with the environment's relays, so the
 * grant is issued as asked, within the environment's lifetime ceiling, unless it names a denied endpoint, its tenant
 * is over a quota (from version 2), or no relay has room for it.
 */
export async function exchangeGrant(grant: Grant, options: IssueOptions): Promise<GrantExchangeResult> {
  const endpointId = grant.requested_capabilities.iroh?.endpoint_id;
  if (endpointId !== undefined && useEnvironment().variables.DENIED_IROH_ENDPOINTS.includes(endpointId)) {
    throw new GatekeeperError('invalid_endpoint_id');
  }
  return issueCredentials(grant, options);
}
