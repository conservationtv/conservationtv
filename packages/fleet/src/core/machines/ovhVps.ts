import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { local, remote, type types as commandTypes } from '@pulumi/command';
import * as pulumi from '@pulumi/pulumi';
import dedent from 'dedent';
import type { FirewallTarget, HostClaimLedger, Machine, SshAccess } from '../contracts';
import { shellQuote, writeFileScript } from '../shell';
import { MachineClaimLedger } from './claims';
import { INSTALL_DOCKER, SSHD_CONFIG_PATH, sshdConfig, type MachineCloudInit } from './cloudInit';
import { HOST_FIREWALL_DIR, HOST_FIREWALL_PATH, LOAD_HOST_FIREWALL, renderHostFirewall } from './hostFirewall';
import type { Installed } from './ovhVpsInstall';
import { readMachineIdentity, sshConnection, type MachineArgsBase } from './shared';

export interface OvhVpsMachineArgs extends MachineArgsBase {
  /**
   * The VPS to take over, by its service name (`vps-1a2b3c4d.vps.ovh.net`). Order it yourself: OVH's VPS orders are
   * paid up front and often wait on stock. The first deploy reinstalls it, erasing everything on it.
   */
  serviceName: string;
  /** OVH's datacentre for the VPS, such as `UK` or `GRA`: shown in directories and summaries. */
  region: string;
  /** The image to install, by OVH's name for it. Defaults to `Ubuntu 24.04`. Changing it reinstalls the VPS. */
  image?: string;
}

const USER = 'root';
const INSTALL_SCRIPT = join(__dirname, 'ovhVpsInstall.js');
const SERVICE_NAME = /^vps-[a-z0-9]+\.vps\.ovh\.[a-z]+$/;

/**
 * What the image runs once, on its first boot: the fleet key for root, and sshd on the fleet's port taking keys only.
 * Ubuntu starts sshd from a socket whose port systemd derives from sshd's configuration, so both are restarted.
 */
export function ovhFirstBootScript(ssh: SshAccess, publicKey: string): string {
  return dedent`
    #!/bin/bash
    set -eu
    install -m 0700 -d /root/.ssh
    echo ${shellQuote(publicKey.trim())} > /root/.ssh/authorized_keys
    chmod 0600 /root/.ssh/authorized_keys
    ${writeFileScript(SSHD_CONFIG_PATH, `${sshdConfig(ssh.port)}\n`)}
    install -m 0755 -d /run/sshd
    sshd -t
    systemctl daemon-reload
    if systemctl is-enabled --quiet ssh.socket 2>/dev/null; then systemctl restart ssh.socket; fi
    systemctl restart ssh
  `;
}

/** A file `cloudInit` adds, with its content resolved. */
interface SetupFile {
  path: string;
  content: string;
  permissions?: string;
}

/** What `cloudInit` adds to the machine's setup, with every content resolved. */
interface SetupAdditions {
  packages: string[];
  files: SetupFile[];
  commands: string[];
}

/**
 * Sets the machine up, as cloud-init does on providers that take user data: Docker, the host firewall, then the
 * stack's additions. Safe to run again, which it is whenever it changes.
 */
export function ovhSetupScript(hostname: string, ssh: SshAccess, additions: SetupAdditions): string {
  return [
    'set -eu',
    'export DEBIAN_FRONTEND=noninteractive',
    // The image finishes its own first boot under cloud-init, holding apt's lock while it does.
    'cloud-init status --wait >/dev/null 2>&1 || true',
    `hostnamectl set-hostname ${shellQuote(hostname)}`,
    INSTALL_DOCKER,
    `apt-get install -y ${['nftables', ...additions.packages].map(shellQuote).join(' ')}`,
    `install -m 0755 -d ${HOST_FIREWALL_DIR}`,
    writeFileScript(HOST_FIREWALL_PATH, renderHostFirewall(ssh), '0755'),
    LOAD_HOST_FIREWALL,
    'systemctl enable nftables.service',
    ...additions.files.map(file => writeFileScript(file.path, file.content, file.permissions)),
    ...additions.commands
  ].join('\n');
}

/** The stack's additions once their contents are known. Files are written as root, so none may name another owner. */
function resolveAdditions(cloudInit: MachineCloudInit = {}): pulumi.Output<SetupAdditions> {
  const files = cloudInit.files ?? [];
  // Checked here, at plan time, rather than failing on the machine.
  for (const file of files) {
    if (!file.path.startsWith('/')) throw new Error(`Machine file path "${file.path}" must be absolute.`);
    if (file.owner !== undefined && file.owner !== 'root:root') {
      throw new Error(`Machine file "${file.path}" must be owned by root:root on an OVH VPS.`);
    }
  }
  return pulumi
    .all({ contents: pulumi.all(files.map(file => file.content)), commands: pulumi.all(cloudInit.commands ?? []) })
    .apply(({ contents, commands }) => ({
      packages: cloudInit.packages ?? [],
      files: files.map((file, index) => ({ path: file.path, content: contents[index], permissions: file.permissions })),
      commands
    }));
}

/**
 * An OVH VPS that was ordered already, reinstalled with the fleet's key and set up behind a firewall of its own.
 *
 * OVH's VPS has neither user data nor a firewall in front of it that suits a relay (its Edge Network Firewall drops
 * UDP 443 once enabled, which breaks QUIC: leave it off for the VPS's address). So:
 *
 * 1. `<name>-install`, a local command calling OVH's API, reinstalls the VPS with a first-boot script that gives root
 *    the fleet key and moves sshd to the fleet's port. It runs again, erasing the VPS again, when the VPS, the image
 *    or the fleet key changes: when another provider would replace the machine. The address stays, so `installation`
 *    changes to have everything deployed again.
 * 2. `<name>-setup` installs Docker, the host firewall (`hostFirewall.ts`) and the stack's `cloudInit` additions over
 *    SSH, again whenever any of them changes.
 *
 * The OVH service account comes from the environment Pulumi runs in (see `ovhVpsInstall.ts`). Removing the machine
 * leaves the VPS as it is, and its subscription running.
 */
export class OvhVpsMachine extends pulumi.ComponentResource implements Machine {
  public readonly id: string;
  public readonly displayName: string;
  public readonly provider = 'ovh-vps';
  public readonly region: string;
  public readonly hostname: string;
  public readonly address: pulumi.Output<string>;
  public readonly addressV6?: pulumi.Output<string>;
  public readonly connection: pulumi.Output<commandTypes.input.remote.ConnectionArgs>;
  public readonly sudo = false;
  public readonly ready: pulumi.Resource;
  public readonly installation: pulumi.Output<string>;
  public readonly firewall: FirewallTarget;
  public readonly claims: HostClaimLedger;

  public constructor(name: string, args: OvhVpsMachineArgs, opts?: pulumi.ComponentResourceOptions) {
    super('fleet:core:OvhVpsMachine', name, {}, opts);
    const { fleet } = args;
    const identity = readMachineIdentity(name, args, 63);
    if (!SERVICE_NAME.test(args.serviceName)) {
      throw new Error(`OVH VPS service name "${args.serviceName}" must look like vps-1a2b3c4d.vps.ovh.net.`);
    }
    this.id = identity.id;
    this.displayName = identity.displayName;
    this.region = args.region;
    this.hostname = identity.hostname;
    this.claims = new MachineClaimLedger(this.id);
    const image = args.image ?? 'Ubuntu 24.04';

    // Node's path and the script's differ between a workstation and CI, so a change to the command only reads.
    const run = (action: 'install' | 'describe') =>
      `${shellQuote(process.execPath)} ${shellQuote(INSTALL_SCRIPT)} ${action}`;
    const install = new local.Command(
      `${name}-install`,
      {
        create: run('install'),
        update: run('describe'),
        environment: {
          FLEET_OVH_SERVICE: args.serviceName,
          FLEET_OVH_IMAGE: image,
          FLEET_OVH_PUBLIC_KEY: fleet.publicKeyOpenSsh,
          FLEET_OVH_FIRST_BOOT: fleet.publicKeyOpenSsh.apply(key => ovhFirstBootScript(fleet.ssh, key))
        },
        triggers: [args.serviceName, image, fleet.publicKeyOpenSsh]
      },
      // The first-boot script only matters to an install, so a change to it alone reinstalls nothing.
      { parent: this, ignoreChanges: ['environment.FLEET_OVH_FIRST_BOOT'] }
    );
    // SAFETY: ovhVpsInstall prints one JSON `Installed` on stdout, or exits non-zero and fails the command.
    const installed = install.stdout.apply(stdout => JSON.parse(stdout) as Installed);
    this.installation = install.id;
    this.address = installed.ipv4;
    this.addressV6 = args.enableIpv6
      ? installed.apply(({ ipv6 }) => {
          if (ipv6 === undefined) throw new Error(`OVH VPS ${args.serviceName} has no IPv6 address.`);
          return ipv6;
        })
      : undefined;
    this.connection = sshConnection(fleet, this.address, USER);

    const setup = resolveAdditions(args.cloudInit).apply(additions =>
      ovhSetupScript(identity.id, fleet.ssh, additions)
    );
    this.ready = new remote.Command(
      `${name}-setup`,
      {
        connection: this.connection,
        create: setup,
        update: setup,
        triggers: [setup.apply(script => createHash('sha256').update(script).digest('hex')), this.installation]
      },
      { parent: this }
    );
    this.firewall = { kind: 'host', connection: this.connection, ready: this.ready, installation: this.installation };

    this.registerOutputs({ address: this.address, addressV6: this.addressV6, hostname: this.hostname });
  }
}
