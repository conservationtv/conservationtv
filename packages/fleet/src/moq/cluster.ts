import * as pulumi from '@pulumi/pulumi';
import { endpointUrl, requireEndpoint } from '../core/compose/endpoints';
import { ComposeWorkload } from '../core/compose/workload';
import type {
  DeploymentSummary,
  DnsZone,
  Machine,
  PublicTlsMaterial,
  Rollout,
  WorkloadTarget
} from '../core/contracts';
import { readHostname } from '../core/validate';
import { relayDirectory, type RelayDirectoryEntry } from '../relay/directory';
import { MOQ_HTTPS_ENDPOINT, MOQ_WEBTRANSPORT_ENDPOINT, moqNodeUrl, moqRelayApp, type MoqRelayAuth } from './relayApp';

/** A relay of the cluster. It dials the relays gatekeeper's peer list names, so it names no peers itself. */
export interface MoqRelay extends WorkloadTarget {
  /** The relay's own stateless-reset key, kept across its generations: `MoqRelayAppArgs.resetSecret`. */
  resetSecret: pulumi.Input<string>;
}

export interface MoqRelayClusterArgs {
  relays: MoqRelay[];
  /**
   * Must cover every relay hostname. A renewal is renamed into place and each relay reloads it for new connections:
   * nothing restarts or redeploys.
   */
  tls: PublicTlsMaterial;
  dns?: DnsZone;
  image?: string;
  auth: MoqRelayAuth;
  /** `serial` hands each relay over to its next generation in turn, health-gated, before the next relay starts. */
  rollout?: Rollout;
  /** `MoqRelayAppArgs.generation`: bump to hand every relay to a new generation, e.g. after the auth key rotates. */
  generation?: string;
}

export interface MoqRelayDirectoryEntry extends RelayDirectoryEntry {
  connectUrl: string;
  webtransportUrl: string;
  publicHealthUrl: string;
}

/** MoQ relays deployed as one Compose workload, meshed by gatekeeper's peer list (`[cluster.api] url`). */
export class MoqRelayCluster extends pulumi.ComponentResource {
  public readonly directory: pulumi.Output<MoqRelayDirectoryEntry[]>;
  /** In rollout order. */
  public readonly clusterNodeUrls: string[];
  public readonly summary: pulumi.Output<DeploymentSummary[]>;

  public constructor(name: string, args: MoqRelayClusterArgs, opts?: pulumi.ComponentResourceOptions) {
    super('fleet:moq:RelayCluster', name, {}, opts);
    const hostnames = readRelayHostnames(args.relays);
    const relays = new Map(args.relays.map(relay => [relay.machine, relay]));
    const nodeUrl = (machine: Machine) => moqNodeUrl(hostnames.get(machine)!);

    const workload = new ComposeWorkload(
      name,
      {
        targets: args.relays,
        dns: args.dns,
        rollout: args.rollout,
        app: target =>
          moqRelayApp({
            nodeId: target.machine.id,
            hostname: hostnames.get(target.machine)!,
            tls: args.tls,
            auth: args.auth,
            resetSecret: relays.get(target.machine)!.resetSecret,
            image: args.image,
            generation: args.generation
          })
      },
      { parent: this, dependsOn: opts?.dependsOn }
    );

    this.clusterNodeUrls = workload.deployments.map(({ target }) => nodeUrl(target.machine));
    this.directory = relayDirectory(workload.deployments, ({ endpoints, target }) => {
      const https = requireEndpoint(endpoints, MOQ_HTTPS_ENDPOINT);
      return {
        connectUrl: endpointUrl(https, target.hostname),
        webtransportUrl: endpointUrl(requireEndpoint(endpoints, MOQ_WEBTRANSPORT_ENDPOINT), target.hostname),
        publicHealthUrl: endpointUrl(https, target.hostname, https.paths?.health)
      };
    });
    this.summary = workload.summary;
    this.registerOutputs({
      directory: this.directory,
      clusterNodeUrls: this.clusterNodeUrls,
      summary: this.summary
    });
  }
}

/** Each relay's hostname, checked. */
function readRelayHostnames(relays: readonly MoqRelay[]): Map<Machine, string> {
  const hostnames = new Map<Machine, string>();
  for (const { machine, hostname } of relays) {
    hostnames.set(machine, readHostname(hostname, `MoQ relay "${machine.id}" hostname`));
  }
  return hostnames;
}
