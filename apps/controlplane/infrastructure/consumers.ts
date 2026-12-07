import * as pulumi from '@pulumi/pulumi';

// Gatekeeper's consumers live in its database, set through its admin API (`admin.consumers.set`), which is behind
// Cloudflare Access. This stack still generates each consumer's token (so the studio's stack can read it), and applies
// it with an Access service token on every `pulumi up`: setting the token a consumer already has changes nothing.
//
// The provider below is serialised into the Pulumi engine, so everything it uses is inside it.

/** What applying a consumer needs: where gatekeeper is, the consumer, and the Access service token to reach it. */
export interface GatekeeperConsumerInputs {
  gatekeeperUrl: string;
  namespace: string;
  token: string;
  accessClientId: string;
  accessClientSecret: string;
}

interface GatekeeperConsumerState extends GatekeeperConsumerInputs {
  /**
   * False while the deployed gatekeeper predates the admin API (the first release with it: infrastructure is applied
   * before the new version is deployed). The next `pulumi up` (the release's deploy step) applies it.
   */
  applied: boolean;
}

interface OperationManifest {
  operations: Record<string, number[]>;
}

interface ConsumerProvider extends pulumi.dynamic.ResourceProvider<GatekeeperConsumerInputs, GatekeeperConsumerState> {
  apply(inputs: GatekeeperConsumerInputs): Promise<boolean>;
  remove(state: GatekeeperConsumerState): Promise<void>;
}

const provider: ConsumerProvider = {
  async create(inputs) {
    const applied = await this.apply(inputs);
    return { id: inputs.namespace, outs: { ...inputs, applied } };
  },

  async diff(_id, olds, news) {
    const replaces = olds.namespace === news.namespace ? [] : ['namespace'];
    const changed =
      !olds.applied ||
      olds.token !== news.token ||
      olds.gatekeeperUrl !== news.gatekeeperUrl ||
      olds.accessClientId !== news.accessClientId ||
      olds.accessClientSecret !== news.accessClientSecret;
    return { changes: changed || replaces.length > 0, replaces, deleteBeforeReplace: true };
  },

  async update(_id, _olds, news) {
    const applied = await this.apply(news);
    return { outs: { ...news, applied } };
  },

  async delete(_id, state) {
    await this.remove(state);
  },

  async apply(inputs: GatekeeperConsumerInputs): Promise<boolean> {
    const base = inputs.gatekeeperUrl.replace(/\/+$/u, '');
    const manifest = await fetch(`${base}/operations.json`);
    if (!manifest.ok) throw new Error(`Gatekeeper's operation manifest answered HTTP ${manifest.status}`);
    // SAFETY: the manifest is versioned-api's OperationManifest, which gatekeeper serves at this path.
    const { operations } = (await manifest.json()) as OperationManifest;
    if (!operations['admin.consumers.set']?.includes(1)) return false;
    const response = await fetch(`${base}/admin/api/consumers/${encodeURIComponent(inputs.namespace)}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'operation-version': '1',
        'cf-access-client-id': inputs.accessClientId,
        'cf-access-client-secret': inputs.accessClientSecret
      },
      body: JSON.stringify({ token: inputs.token }),
      redirect: 'manual'
    });
    if (!response.ok) {
      throw new Error(
        `Gatekeeper refused consumer ${inputs.namespace}: HTTP ${response.status} ${await response.text()}`
      );
    }
    return true;
  },

  /** Remove the consumer, if gatekeeper has it; one it never took, or no longer has, is already gone. */
  async remove(state: GatekeeperConsumerState): Promise<void> {
    if (!state.applied) return;
    const base = state.gatekeeperUrl.replace(/\/+$/u, '');
    const response = await fetch(`${base}/admin/api/consumers/${encodeURIComponent(state.namespace)}`, {
      method: 'DELETE',
      headers: {
        'operation-version': '1',
        'cf-access-client-id': state.accessClientId,
        'cf-access-client-secret': state.accessClientSecret
      },
      redirect: 'manual'
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`Gatekeeper refused to remove consumer ${state.namespace}: HTTP ${response.status}`);
    }
  }
};

/** The Pulumi inputs of a consumer: each may be an output of another resource. */
export interface GatekeeperConsumerArgs {
  gatekeeperUrl: pulumi.Input<string>;
  namespace: pulumi.Input<string>;
  token: pulumi.Input<string>;
  accessClientId: pulumi.Input<string>;
  accessClientSecret: pulumi.Input<string>;
}

export class GatekeeperConsumer extends pulumi.dynamic.Resource {
  public readonly applied!: pulumi.Output<boolean>;

  constructor(name: string, args: GatekeeperConsumerArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      provider,
      name,
      { ...args, applied: undefined },
      {
        ...opts,
        additionalSecretOutputs: ['token', 'accessClientSecret']
      }
    );
  }
}
