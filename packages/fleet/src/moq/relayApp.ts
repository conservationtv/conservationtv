import { MOQ_RELAY_IMAGE, MOQ_WIRE } from '@conservationtv/moq-generation';
import * as pulumi from '@pulumi/pulumi';
import type { ComposeApp, PublicTlsMaterial } from '../core/contracts';
import { readHttpsUrl } from '../core/validate';

/** The relay image the fleet runs, at the platform's one MoQ generation (packages/moq-generation). */
export { MOQ_RELAY_IMAGE };
export const MOQ_HTTPS_ENDPOINT = 'moq.https';
export const MOQ_WEBTRANSPORT_ENDPOINT = 'moq.webtransport';
export const MOQ_PROMETHEUS_ENDPOINT = 'moq.prometheus';

const dir = '/opt/moq';
// QUIC (WebTransport) and HTTPS share one port; the listeners in relay.toml and the endpoints derive from it.
const publicPort = 443;
const internalPort = 9101;
const containerCertPath = '/etc/moq/certs/public/node/fullchain.pem';
const containerKeyPath = '/etc/moq/certs/public/node/privkey.pem';
/** The stats tier the relays' own links are counted in. */
const clusterTier = 'cluster';

export interface MoqRelayAuth {
  /** HTTPS origin of the admission service relays call back to, without a path. */
  origin: string;
  /**
   * Shared key relays present on admission callbacks and peer-list fetches (gatekeeper's `MOQ_RELAY_TOKEN`). Peers
   * present per-link tokens from the peer list, so there is no cluster secret.
   */
  token: pulumi.Input<string>;
}

export interface MoqRelayAppArgs {
  /** Stable relay id: names the stats node. */
  nodeId: string;
  /** Public hostname the relay serves and advertises to its peers. */
  hostname: string;
  tls: PublicTlsMaterial;
  auth: MoqRelayAuth;
  image?: string;
}

/** The admission callback URL, carrying `authToken` as userinfo so moq-relay sends it as HTTP Basic credentials. */
export function moqAuthUrl(authOrigin: string, authToken: string): string {
  const url = new URL('/relays/moq/admission', authOrigin);
  url.username = 'moq-relay';
  url.password = authToken;
  return url.toString();
}

/**
 * The peer-list URL (`[cluster.api] url`): gatekeeper's list of the relays `nodeId` dials, each with a token for the
 * link. It carries `authToken` as userinfo too, which moq-relay sends as HTTP Basic credentials, as on the callback.
 */
export function moqPeersUrl(authOrigin: string, authToken: string, nodeId: string): string {
  const url = new URL('/relays/moq/peers', authOrigin);
  url.username = 'moq-relay';
  url.password = authToken;
  url.searchParams.set('node', nodeId);
  return url.toString();
}

export function moqNodeUrl(hostname: string): string {
  return `https://${hostname}/`;
}

export function moqRelayApp(args: MoqRelayAppArgs): ComposeApp {
  const origin = readAuthOrigin(args.auth.origin);
  // Environment variables in the private compose file: relay.toml is world-readable.
  const authToken = pulumi.secret(args.auth.token).apply(token => {
    if (!token.trim() || /[\r\n]/.test(token)) throw new Error('MoQ auth token must be a non-empty single-line key.');
    return token;
  });
  const authUrl = authToken.apply(token => moqAuthUrl(origin, token));
  const peersUrl = authToken.apply(token => moqPeersUrl(origin, token, args.nodeId));
  return {
    name: 'moq',
    dir,
    services: {
      relay: {
        image: args.image ?? MOQ_RELAY_IMAGE,
        // The image runs as uid 65532, which cannot bind port 443 on the host network: Docker raises
        // NET_BIND_SERVICE only in the bounding set for a non-root user, and the host's unprivileged port start
        // applies. Root, as the relay ran before 0.22, binds it with no host change and reads the root-owned
        // certificates. Every generation on a host must run as the same user to hand off.
        user: '0:0',
        restart: 'unless-stopped',
        network_mode: 'host',
        pull_policy: 'always',
        ulimits: { nofile: { soft: 65536, hard: 65536 } },
        environment: { MOQ_AUTH_URL: authUrl, MOQ_CLUSTER_API_URL: peersUrl },
        volumes: [`${dir}/relay.toml:/etc/moq/relay.toml:ro`, `${dir}/certs:/etc/moq/certs:ro`],
        command: ['/etc/moq/relay.toml']
      }
    },
    endpoints: {
      [MOQ_HTTPS_ENDPOINT]: {
        service: 'relay',
        port: publicPort,
        transport: 'tcp',
        visibility: 'public',
        scheme: 'https',
        paths: { health: '/health' },
        description: 'MoQ HTTPS relay endpoint'
      },
      [MOQ_WEBTRANSPORT_ENDPOINT]: {
        service: 'relay',
        port: publicPort,
        transport: 'udp',
        visibility: 'public',
        scheme: 'https',
        description: 'MoQ WebTransport endpoint'
      },
      [MOQ_PROMETHEUS_ENDPOINT]: {
        service: 'relay',
        port: internalPort,
        transport: 'tcp',
        visibility: 'private',
        scheme: 'http',
        paths: { health: '/health', metrics: '/metrics' },
        description: 'MoQ Prometheus metrics, internal health and the links it dials (/nodes)'
      }
    },
    files: [
      { path: `${dir}/relay.toml`, content: renderMoqRelayToml(args.nodeId, args.hostname) },
      { path: `${dir}/certs/public/node/fullchain.pem`, content: args.tls.fullchainPem, onChange: 'restart' },
      {
        path: `${dir}/certs/public/node/privkey.pem`,
        content: args.tls.privateKeyPem,
        mode: '0600',
        onChange: 'restart'
      }
    ],
    health: [
      { url: `http://127.0.0.1:${internalPort}/health` },
      { url: `http://127.0.0.1:${internalPort}/metrics`, expect: '^# HELP moq_relay_' }
    ]
  };
}

/**
 * How many leading path segments the relay's stats are bucketed by: a consumer's namespace and the organisation beneath
 * it (`staging/<organisation>`). Each node publishes one stats broadcast, `.stats/node/<node>`, which lists one
 * `<bucket>/bucket.<epoch>.json` track per bucket to moq-lite-07 readers: each organisation's per-path traffic apart.
 * (Billing reads the same broadcast's `totals.json`, by tier, and each root reads its own view of it: `[stats] roots`.)
 */
const statsDepth = 2;

/**
 * The relay configuration, the same in shape for every relay. Carries no credentials and no peers: the auth and
 * peer-list URLs travel in the environment (`MOQ_AUTH_URL`, `MOQ_CLUSTER_API_URL`), and gatekeeper's peer list names
 * the relays to dial, each with a token for the link. Adding a relay changes the lists, never another relay's files.
 * The relay listens and dials with only the platform's wire version, so a peer or client of another generation is
 * refused loudly rather than negotiated down. Each dial binds its own ephemeral port (`[connect] bind`), which a
 * relay handing off to its replacement needs. Its stats count each session under the tier and label its grant names
 * (gatekeeper's callout), and each root reads its own view of them beneath it, at `<root>/.stats` (`roots`).
 */
export function renderMoqRelayToml(nodeId: string, hostname: string): string {
  const listen = JSON.stringify(`[::]:${publicPort}`);
  const cert = JSON.stringify(containerCertPath);
  const key = JSON.stringify(containerKeyPath);
  const versions = JSON.stringify([MOQ_WIRE]);
  return `[listen]
bind = ${listen}
version = ${versions}

[listen.tls]
cert = ${cert}
key = ${key}

[web.https]
listen = ${listen}
cert = ${cert}
key = ${key}

[connect]
version = ${versions}
bind = "[::]:0"

[cluster]
node = ${JSON.stringify(moqNodeUrl(hostname))}
tier = ${JSON.stringify(clusterTier)}

[stats]
enabled = true
node = ${JSON.stringify(nodeId)}
roots = true
depth = ${statsDepth}

[internal]
listen = "127.0.0.1:${internalPort}"
`;
}

function readAuthOrigin(value: string): string {
  const origin = readHttpsUrl(value, 'MoQ auth origin');
  if (new URL(origin).origin !== origin) throw new Error('MoQ auth origin must be an HTTPS origin without a path.');
  return origin;
}
