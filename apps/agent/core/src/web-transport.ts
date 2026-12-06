import { getLogger } from '@logtape/logtape';

// WebTransport for the agent's own MoQ client (@moq/net), which dials by it where there is one and by WebSocket where
// there is not. Node has none, and a relay that answers WebTransport alone, as Cloudflare's do, refuses a WebSocket:
// the agent could publish there with the moq CLI, which speaks QUIC itself, but not read its broadcast back
// (gateway/streams/relay-check.ts). So the agent installs one as the global the client looks for, from the same
// project as the client: a native addon, built for the platforms the agent runs on. Where it cannot be loaded, as on a
// platform it has no build for, the agent runs as it did without: by WebSocket, to the relays that take one, and what
// it publishes to one that takes none is reported as not there, since it cannot be read back.

const logger = getLogger(['agent', 'web-transport']);

/** Installs WebTransport as the global the agent's MoQ client looks for, once, if it can be loaded. */
export async function installWebTransport(): Promise<void> {
  if ('WebTransport' in globalThis) return;
  try {
    const { install } = await import('@moq/web-transport');
    install();
  } catch (error) {
    logger.warn('WebTransport is unavailable, so relays are dialled by WebSocket alone: {error}', { error });
  }
}
