import * as cloudflare from '@pulumi/cloudflare';
import * as pulumi from '@pulumi/pulumi';
import { ComposeWorkload } from '../compose/workload';
import type { ComposeApp, Machine, WorkloadTarget } from '../contracts';
import { sanitizeName } from '../naming';

// A Cloudflare Tunnel on each machine, and the private services Workers reach through it. A Worker's VPC service
// binding names one service: a host and port as the tunnel's machine sees them. `cloudflared` runs on the host's
// network, so a service on the machine's loopback is reached there and stays closed to everyone else. This is not the
// Mesh connector (cloudflareMesh.ts), which joins a machine to a private network and backs no VPC service.

/** cloudflared 2026.12.0; Workers VPC needs 2025.7.0 or later, and its QUIC transport (outbound UDP 7844). */
const DEFAULT_IMAGE =
  'docker.io/cloudflare/cloudflared:2026.12.0@sha256:cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254';
const APP = 'cloudflare-tunnel';

/** Where cloudflared reports whether it is connected, on the machine's loopback. */
const READY_PORT = 20241;

export interface CloudflareTunnelArgs {
  machines: Machine[];
  accountId: pulumi.Input<string>;
  image?: string;
}

/** A plain HTTP service on a machine's loopback, for a Worker to bind to. */
export interface PrivateHttpServiceArgs {
  machine: Machine;
  /** What the service is, as one lowercase label: part of its name in the account. */
  service: string;
  port: number;
}

/** A remotely managed Cloudflare Tunnel on each machine, with nothing published through it. */
export class CloudflareTunnel extends pulumi.ComponentResource {
  /** Each machine's tunnel ID, by machine ID. */
  public readonly tunnelIds: Record<string, pulumi.Output<string>>;
  private readonly accountId: pulumi.Input<string>;
  private readonly workload: ComposeWorkload;

  public constructor(name: string, args: CloudflareTunnelArgs, opts?: pulumi.ComponentResourceOptions) {
    super('fleet:core:CloudflareTunnel', name, {}, opts);
    if (args.machines.length === 0) throw new Error(`CloudflareTunnel "${name}" needs at least one machine.`);
    this.accountId = args.accountId;
    const tunnels = new Map(
      args.machines.map(machine => {
        const tunnel = new cloudflare.ZeroTrustTunnelCloudflared(
          `${name}-${machine.id}`,
          { accountId: args.accountId, name: sanitizeName(machine.hostname), configSrc: 'cloudflare' },
          { parent: this }
        );
        const issued = cloudflare.getZeroTrustTunnelCloudflaredTokenOutput(
          { accountId: args.accountId, tunnelId: tunnel.id },
          { parent: this }
        );
        return [machine.id, { id: tunnel.id, token: pulumi.secret(issued.token) }] as const;
      })
    );
    this.tunnelIds = Object.fromEntries([...tunnels].map(([id, tunnel]) => [id, tunnel.id]));
    const image = args.image ?? DEFAULT_IMAGE;
    this.workload = new ComposeWorkload(
      name,
      {
        targets: args.machines.map(machine => ({ machine, hostname: machine.hostname })),
        app: (target: WorkloadTarget) => tunnelApp(image, tunnels.get(target.machine.id)!.token)
      },
      { parent: this, dependsOn: opts?.dependsOn }
    );
    this.registerOutputs({ tunnelIds: this.tunnelIds, summary: this.workload.summary });
  }

  /**
   * A VPC service for a plain HTTP listener on `machine`'s loopback: its ID is what a Worker's VPC service binding
   * names. Only that host and port are reachable through it.
   */
  public httpService(args: PrivateHttpServiceArgs): pulumi.Output<string> {
    const tunnelId = this.tunnelIds[args.machine.id];
    if (tunnelId === undefined) throw new Error(`Machine "${args.machine.id}" has no tunnel in this CloudflareTunnel.`);
    const service = new cloudflare.ConnectivityDirectoryService(
      `${args.machine.id}-${args.service}`,
      {
        accountId: this.accountId,
        name: `${sanitizeName(args.machine.hostname)}-${args.service}`,
        type: 'http',
        httpPort: args.port,
        host: { ipv4: '127.0.0.1', network: { tunnelId } }
      },
      { parent: this, dependsOn: [this.workload] }
    );
    return service.serviceId;
  }
}

function tunnelApp(image: string, token: pulumi.Output<string>): ComposeApp {
  return {
    name: APP,
    services: {
      [APP]: {
        image,
        container_name: APP,
        // The host's network, so the machine's loopback is the tunnel's too.
        network_mode: 'host',
        restart: 'unless-stopped',
        command: ['tunnel', '--no-autoupdate', '--metrics', `127.0.0.1:${String(READY_PORT)}`, 'run'],
        environment: { TUNNEL_TOKEN: token }
      }
    },
    health: [{ url: `http://127.0.0.1:${String(READY_PORT)}/ready` }]
  };
}
