import * as digitalocean from '@pulumi/digitalocean';
import * as pulumi from '@pulumi/pulumi';
import type { FirewallRule, FirewallTarget } from '../contracts';
import { resourceName, truncateWithHash } from '../naming';
import { createHostIngress } from './hostFirewall';
import { createOpenStackRules, toDigitalOceanInbound } from './rules';

export interface MachineIngressArgs {
  firewall: FirewallTarget;
  rules: FirewallRule[];
}

export class MachineIngress extends pulumi.ComponentResource {
  public constructor(name: string, args: MachineIngressArgs, opts?: pulumi.ComponentResourceOptions) {
    super('fleet:core:MachineIngress', name, {}, opts);
    const { firewall, rules } = args;
    if (rules.length) {
      switch (firewall.kind) {
        case 'digitalocean':
          new digitalocean.Firewall(
            name,
            {
              name: truncateWithHash(resourceName(firewall.cloudName, name), 64),
              dropletIds: [firewall.dropletId],
              inboundRules: rules.map(toDigitalOceanInbound),
              outboundRules: []
            },
            { parent: this }
          );
          break;
        case 'openstack':
          createOpenStackRules(name, firewall, 'ingress', rules, this);
          break;
        case 'host':
          createHostIngress(name, firewall, rules, this);
          break;
      }
    }
    this.registerOutputs({});
  }
}
