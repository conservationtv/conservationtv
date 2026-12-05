import { createHash } from 'node:crypto';
import { remote } from '@pulumi/command';
import * as pulumi from '@pulumi/pulumi';
import type { FirewallRule, HostFirewallTarget, SshAccess } from '../contracts';
import { portText } from '../firewall';
import { sanitizeName } from '../naming';
import { shellQuote, writeFileScript } from '../shell';

// A firewall on the machine itself, for providers that have none in front of it. Everything is in one nftables table,
// `inet fleet`, so Docker's own tables are never touched. Only what arrives for the machine is filtered: loopback,
// replies, ICMP and the fleet's SSH port pass, and the rest must match a rule a deployment added. Deployments' rules
// are files in a directory the base ruleset includes, and loading the base ruleset replaces the table, their rules and
// all, in one transaction. Ubuntu's `nftables.service` loads it at boot.
//
// The relays run on the host's network, so `input` is where their traffic arrives. A port Docker publishes for a
// bridged container is forwarded instead and never meets these rules.

/** The base ruleset: Ubuntu's `nftables.service` loads this path. */
export const HOST_FIREWALL_PATH = '/etc/nftables.conf';
/** Where each deployment's rules are written, one file each. */
export const HOST_FIREWALL_DIR = '/etc/fleet/firewall.d';

/** Loads the base ruleset and every deployment's rules. */
export const LOAD_HOST_FIREWALL = `nft -f ${HOST_FIREWALL_PATH}`;

const ALL_IPV4 = '0.0.0.0/0';
const ALL_IPV6 = '::/0';

/** What a rule matches besides its source: `tcp dport 443`, or the ICMP of the address family it is for. */
function matchOf(rule: FirewallRule, family: 'ip' | 'ip6' | undefined): string {
  if (rule.protocol !== 'icmp') {
    const port = portText(rule);
    return port === undefined ? `meta l4proto ${rule.protocol}` : `${rule.protocol} dport ${port}`;
  }
  if (family === 'ip') return 'meta l4proto icmp';
  if (family === 'ip6') return 'meta l4proto ipv6-icmp';
  return 'meta l4proto { icmp, ipv6-icmp }';
}

/**
 * The nftables statements accepting what `rule` allows: one for a rule open to everywhere, otherwise one for each
 * address family it names sources in.
 */
export function hostFirewallStatements(rule: FirewallRule): string[] {
  const ipv4 = rule.sourceCidrs.filter(cidr => !cidr.includes(':'));
  const ipv6 = rule.sourceCidrs.filter(cidr => cidr.includes(':'));
  if (ipv4.includes(ALL_IPV4) && ipv6.includes(ALL_IPV6)) return [`${matchOf(rule, undefined)} accept`];
  const statements: string[] = [];
  if (ipv4.includes(ALL_IPV4)) statements.push(`meta nfproto ipv4 ${matchOf(rule, 'ip')} accept`);
  else if (ipv4.length > 0) statements.push(`ip saddr { ${ipv4.join(', ')} } ${matchOf(rule, 'ip')} accept`);
  if (ipv6.includes(ALL_IPV6)) statements.push(`meta nfproto ipv6 ${matchOf(rule, 'ip6')} accept`);
  else if (ipv6.length > 0) statements.push(`ip6 saddr { ${ipv6.join(', ')} } ${matchOf(rule, 'ip6')} accept`);
  return statements;
}

/** The base ruleset: default-deny for what arrives, with the fleet's SSH port open to its allowed sources. */
export function renderHostFirewall(ssh: SshAccess): string {
  const sshRules = hostFirewallStatements({ protocol: 'tcp', port: ssh.port, sourceCidrs: ssh.allowedCidrs });
  return `#!/usr/sbin/nft -f
# Managed by the fleet. Deployments' rules are in ${HOST_FIREWALL_DIR}.
table inet fleet
delete table inet fleet

table inet fleet {
  chain input {
    type filter hook input priority filter; policy drop;
    iif "lo" accept
    ct state established,related accept
    ct state invalid drop
    meta l4proto { icmp, ipv6-icmp } accept
    udp sport 67 udp dport 68 accept
    udp sport 547 udp dport 546 accept
${sshRules.map(statement => `    ${statement}`).join('\n')}
  }
}

include "${HOST_FIREWALL_DIR}/*.nft"
`;
}

/** A deployment's rules, as a file the base ruleset includes. */
export function renderHostIngress(rules: readonly FirewallRule[]): string {
  const statements = rules.flatMap(hostFirewallStatements);
  return `${statements.map(statement => `add rule inet fleet input ${statement}`).join('\n')}\n`;
}

/**
 * Writes `rules` to the machine as `name`'s file and loads them, again whenever they change or the machine is
 * reinstalled; removing the resource removes them.
 */
export function createHostIngress(
  name: string,
  firewall: HostFirewallTarget,
  rules: readonly FirewallRule[],
  parent: pulumi.Resource
): remote.Command {
  const path = `${HOST_FIREWALL_DIR}/${sanitizeName(name)}.nft`;
  const content = renderHostIngress(rules);
  const write = ['set -eu', writeFileScript(path, content), LOAD_HOST_FIREWALL].join('\n');
  // The base ruleset is gone with a machine that was reinstalled, and there is then nothing to reload.
  const remove = `rm -f ${shellQuote(path)}\nif [ -f ${HOST_FIREWALL_PATH} ]; then ${LOAD_HOST_FIREWALL}; fi`;
  return new remote.Command(
    name,
    {
      connection: firewall.connection,
      create: write,
      update: write,
      delete: remove,
      triggers: [createHash('sha256').update(content).digest('hex'), firewall.installation]
    },
    // Replacing in the default order would remove the file the replacement had just written.
    { parent, dependsOn: [firewall.ready], deleteBeforeReplace: true }
  );
}
