import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { admitIrohEndpoint } from '../relays/iroh.ts';
import { admitMoqSession, isRelayToken } from '../relays/moq.ts';
import { peersOf, relayNamed } from '../relays/peers.ts';

// Relay-facing endpoints speak each relay's fixed protocol, so they are hidden from the published contract, SDK and CLI.

const irohStatus = { allow: 200, deny: 403, unauthenticated: 401 } as const;

export default new Hono()
  // moq-relay `--auth-url`: one moq-auth Request per session event. A 2xx carrying a Grant admits, 401 or 403 refuses
  // (a 403 with moq-auth's `{ reason }`), and the reply to `end` is ignored.
  .post('/relays/moq/admission', describeRoute({ hide: true }), async c => {
    const admission = await admitMoqSession(c.req.header('authorization'), await c.req.text());

    c.header('Cache-Control', 'no-store');
    // Based on the outcome of the admission.
    switch (admission.outcome) {
      case 'granted':
        return c.json(admission.grant, 200);
      case 'noted':
        return c.body(null, 204);
      case 'refused':
        console.info(
          JSON.stringify({
            event: 'moq_session_refused',
            kind: admission.kind,
            reason: admission.reason,
            tier: admission.tier
          })
        );
        // moq-auth's refusal, `reason` and the `tier` it is counted under, beside our own error keys, which the relay
        // ignores.
        return c.json(
          {
            reason: admission.kind,
            tier: admission.tier,
            error: 'access_denied',
            error_description: admission.reason
          },
          403
        );
      case 'unauthenticated':
        return c.json(
          { error: 'unauthorized', error_description: 'The relay callback requires the relay credential.' },
          401
        );
      case 'malformed':
        return c.json({ error: 'invalid_request', error_description: 'Expected a moq-auth request.' }, 400);
    }
  })
  // moq-relay `[cluster.api] url`: the relays this one dials, as the JSON array it reads, re-fetched as `Cache-Control`
  // says. The relay sends the URL's userinfo as HTTP Basic credentials, as it does on the callout, and its own
  // `cluster.node` as a `node` parameter after any the URL carries. A relay gatekeeper does not know dials nobody.
  .get('/relays/moq/peers', describeRoute({ hide: true }), async c => {
    if (!(await isRelayToken(c.req.header('authorization')))) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'unauthorized', error_description: 'The peer list requires the relay credential.' }, 401);
    }
    const relay = relayNamed(c.req.queries('node') ?? []);
    const peers = relay === undefined ? [] : await peersOf(relay.node);
    return c.json(peers, 200, { 'Cache-Control': 'private, max-age=60' });
  })
  // iroh-relay `access.http`: a bodiless POST naming the endpoint, to a URL naming the relay (`?node=`); `200 true`
  // admits, anything else refuses.
  .post('/relays/iroh/admission', describeRoute({ hide: true }), async c => {
    // Prefer the current header, falling back to the one older relays send.
    const admission = await admitIrohEndpoint(
      c.req.header('authorization'),
      c.req.header('x-iroh-endpoint-id') ?? c.req.header('x-iroh-nodeid'),
      c.req.query('node')
    );
    c.header('Cache-Control', 'no-store');
    return c.text(admission === 'allow' ? 'true' : 'false', irohStatus[admission]);
  });
