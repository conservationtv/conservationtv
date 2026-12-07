import { type Endpoint, EndpointAddr, EndpointId } from '@number0/iroh';
import { connect, type IrohHttpClient } from '@strangecyan/iroh-http-node';

const DIAL_TIMEOUT_MS = 10_000;

export class AgentDialler {
  private endpoint: Endpoint | undefined = undefined;
  private relayUrl: string | undefined = undefined;
  private readonly clients = new Map<string, Promise<IrohHttpClient>>();

  attach(endpoint: Endpoint, relayUrl: string | undefined): void {
    this.endpoint = endpoint;
    this.relayUrl = relayUrl;
  }

  /** Close every connection, and dial no more. */
  detach(): void {
    this.endpoint = undefined;
    for (const client of this.clients.values()) void client.then(open => open.close()).catch(() => undefined);
    this.clients.clear();
  }

  /** A request to the agent with this endpoint ID, at a path of its API: a connection that fails is dialled afresh. */
  async fetch(endpointId: string, path: string, init: RequestInit): Promise<Response> {
    const client = await this.client(endpointId);
    try {
      return await client.fetch(path, init);
    } catch (error) {
      this.clients.delete(endpointId);
      client.close();
      throw error;
    }
  }

  private client(endpointId: string): Promise<IrohHttpClient> {
    const open = this.clients.get(endpointId);
    if (open !== undefined) return open;
    const dialling = this.dial(endpointId);
    this.clients.set(endpointId, dialling);
    dialling.catch(() => this.clients.delete(endpointId));
    return dialling;
  }

  private async dial(endpointId: string): Promise<IrohHttpClient> {
    const { endpoint } = this;
    if (endpoint === undefined) throw new Error('The agent’s endpoint is not up yet');
    const address = new EndpointAddr(EndpointId.fromString(endpointId), this.relayUrl);
    const timeout = AbortSignal.timeout(DIAL_TIMEOUT_MS);
    const expired = new Promise<never>((_, reject) => {
      timeout.addEventListener('abort', () => reject(new Error(`Agent ${endpointId} did not answer`)), { once: true });
    });
    const dialled = connect(endpoint, address);
    dialled.then(client => timeout.aborted && client.close()).catch(() => undefined);
    return Promise.race([dialled, expired]);
  }
}
