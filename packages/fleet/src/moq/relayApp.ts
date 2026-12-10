import { createHash } from 'node:crypto';
import { MOQ_RELAY_IMAGE, MOQ_WIRE } from '@conservationtv/moq-generation';
import * as pulumi from '@pulumi/pulumi';
import { HANDOFF_LABEL } from '../core/compose/lifecycle';
import type { ComposeApp, PublicTlsMaterial } from '../core/contracts';
import { readHttpsUrl } from '../core/validate';

/** The relay image the fleet runs, at the platform's one MoQ generation (packages/moq-generation). */
export { MOQ_RELAY_IMAGE };
export const MOQ_HTTPS_ENDPOINT = 'moq.https';
export const MOQ_WEBTRANSPORT_ENDPOINT = 'moq.webtransport';
export const MOQ_PROMETHEUS_ENDPOINT = 'moq.prometheus';
/**
 * The line a relay prints once its QUIC listener is up, taken over or bound cold: the field is printed quoted. The
 * relay colours the line; a log check reads it as plain text.
 */
export const MOQ_LISTENING_LOG = 'listening addr=.* kind="quic"';

const dir = '/opt/moq';
// QUIC (WebTransport) and HTTPS share one port; the listeners in relay.toml and the endpoints derive from it.
const publicPort = 443;
const internalPort = 9101;
const containerCertPath = '/etc/moq/certs/public/node/fullchain.pem';
const containerKeyPath = '/etc/moq/certs/public/node/privkey.pem';
const containerResetKeyPath = '/etc/moq/secrets/reset-key';
/** Where both generations of a relay meet to hand the listening sockets on: shared through `${dir}/run`. */
const containerRunDir = '/run/moq-relay';
/** How long a stopping relay gives its sessions to leave after asking them to (GOAWAY) before closing them. */
const drainTimeout = '10s';
/** Past `drainTimeout`, so Docker never kills a relay mid-drain: a forced drain overruns it by under half a second. */
const stopGracePeriod = '20s';
/**
 * How often a relay pings its peers: a peer that stops answering (crashed, not drained) is dropped within about a
 * second, so a dual-homed publisher's other route takes over in well under a second rather than after ~6 s.
 */
const peerPingInterval = '500ms';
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
  /**
   * 64 lowercase hex characters (32 bytes), the relay's own and kept across its generations: the key its QUIC stateless
   * resets are made with, so a generation taking over can reset the sessions of one that died mid-drain at once.
   */
  resetSecret: pulumi.Input<string>;
  image?: string;
  /**
   * Bump to start a new generation when only something the generation does not hash changes: the auth key in the
   * relay's environment. The image and the configuration start one by themselves.
   */
  generation?: string;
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

/**
 * One relay, deployed by handoff: each generation (its image and configuration) is its own compose service,
 * `relay-<generation>`, started beside the one serving, which hands it every listening socket through `${dir}/run`,
 * drains its sessions and exits. Certificates and the reset key are renamed into place and reloaded without a restart.
 */
export function moqRelayApp(args: MoqRelayAppArgs): ComposeApp {
  const origin = readAuthOrigin(args.auth.origin);
  // Environment variables in the private compose file: relay.toml is world-readable.
  const authToken = pulumi.secret(args.auth.token).apply(token => {
    if (!token.trim() || /[\r\n]/.test(token)) throw new Error('MoQ auth token must be a non-empty single-line key.');
    return token;
  });
  const resetSecret = pulumi.secret(args.resetSecret).apply(secret => {
    if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error('MoQ reset secret must be 64 lowercase hex characters.');
    return secret;
  });
  const authUrl = authToken.apply(token => moqAuthUrl(origin, token));
  const peersUrl = authToken.apply(token => moqPeersUrl(origin, token, args.nodeId));
  const image = args.image ?? MOQ_RELAY_IMAGE;
  const toml = renderMoqRelayToml(args.nodeId, args.hostname);
  const generation = moqRelayGeneration(image, toml, args.generation);
  const service = `relay-${generation}`;
  // Each generation reads its own file: a file mounted on its own is mounted by inode, so the generation still
  // draining keeps the one it started with only if the next is written beside it.
  const config = `relay-${generation}.toml`;
  return {
    name: 'moq',
    dir,
    rollout: 'handoff',
    services: {
      [service]: {
        image,
        // The image runs as uid 65532, which cannot bind port 443 on the host network: Docker raises
        // NET_BIND_SERVICE only in the bounding set for a non-root user, and the host's unprivileged port start
        // applies. Root, as the relay ran before 0.22, binds it with no host change and reads the root-owned
        // certificates. Every generation on a host must run as the same user to hand off.
        user: '0:0',
        // A drained relay exits 0, a handed-off one included, even when its drain is forced: only a crash restarts it.
        restart: 'on-failure',
        stop_grace_period: stopGracePeriod,
        network_mode: 'host',
        pull_policy: 'always',
        labels: { [HANDOFF_LABEL]: 'relay' },
        ulimits: { nofile: { soft: 65536, hard: 65536 } },
        environment: { MOQ_AUTH_URL: authUrl, MOQ_CLUSTER_API_URL: peersUrl },
        volumes: [
          `${dir}/${config}:/etc/moq/relay.toml:ro`,
          `${dir}/certs:/etc/moq/certs:ro`,
          `${dir}/secrets:/etc/moq/secrets:ro`,
          `${dir}/run:${containerRunDir}`
        ],
        command: ['/etc/moq/relay.toml']
      }
    },
    directories: [{ path: 'run', mode: '0750' }],
    endpoints: {
      [MOQ_HTTPS_ENDPOINT]: {
        service,
        port: publicPort,
        transport: 'tcp',
        visibility: 'public',
        scheme: 'https',
        paths: { health: '/health' },
        description: 'MoQ HTTPS relay endpoint'
      },
      [MOQ_WEBTRANSPORT_ENDPOINT]: {
        service,
        port: publicPort,
        transport: 'udp',
        visibility: 'public',
        scheme: 'https',
        description: 'MoQ WebTransport endpoint'
      },
      [MOQ_PROMETHEUS_ENDPOINT]: {
        service,
        port: internalPort,
        transport: 'tcp',
        visibility: 'private',
        scheme: 'http',
        paths: { health: '/health', metrics: '/metrics' },
        description: 'MoQ Prometheus metrics, internal health and the links it dials (/nodes)'
      }
    },
    files: [
      { path: `${dir}/${config}`, content: toml },
      // Watched by the relay and reloaded for new connections: renaming a renewed pair into place restarts nothing.
      {
        path: `${dir}/certs/public/node/fullchain.pem`,
        content: args.tls.fullchainPem,
        onChange: 'none',
        write: 'replace'
      },
      {
        path: `${dir}/certs/public/node/privkey.pem`,
        content: args.tls.privateKeyPem,
        mode: '0600',
        onChange: 'none',
        write: 'replace'
      },
      { path: `${dir}/secrets/reset-key`, content: resetSecret, mode: '0600', onChange: 'none', write: 'replace' }
    ],
    // The new generation's own QUIC listener (taken over or bound cold), then the internal endpoints.
    health: [
      { log: MOQ_LISTENING_LOG },
      { url: `http://127.0.0.1:${internalPort}/health` },
      { url: `http://127.0.0.1:${internalPort}/metrics`, expect: '^# HELP moq_relay_' }
    ],
    steps: [
      {
        // Once the old generation has exited, its configuration is no one's (relay.toml: before generations).
        name: 'prune-generations',
        script: `find . -maxdepth 1 -type f \\( -name 'relay.toml' -o -name 'relay-*.toml' \\) ! -name '${config}' -delete`,
        triggers: [generation]
      }
    ]
  };
}

/**
 * What a relay process is, as a short name: its image and its configuration, which carry no secrets, and an explicit
 * bump. A new generation is handed the old one's sockets; the same generation is left running.
 */
export function moqRelayGeneration(image: string, toml: string, bump = ''): string {
  return createHash('sha256').update(`${image}\n${toml}\n${bump}`).digest('hex').slice(0, 8);
}

/**
 * How many leading path segments the relay's stats are bucketed by: a consumer's namespace and the organisation beneath
 * it (`staging/<organisation>`). Each node publishes one stats broadcast, `.stats/node/<node>`, which lists one
 * `<bucket>/bucket.<epoch>.json` track per bucket to moq-lite-07 readers: each organisation's per-path traffic apart.
 * (Billing reads the same broadcast's `totals.json`, by tier, and each root reads its own view of it: `[stats] roots`.)
 */
const statsDepth = 2;

/**
 * The relay configuration, the same in shape for every relay. A stop drains: every session is asked to go elsewhere
 * (GOAWAY) and closed once `drain_timeout` passes. A starting relay takes every listening socket over from the one
 * serving (`[handoff]`, on per-thread QUIC workers), which then drains, and resets the sessions of one that died
 * mid-drain with the key both share (`[listen.reset]`). Carries no credentials and no peers: the auth and
 * peer-list URLs travel in the environment (`MOQ_AUTH_URL`, `MOQ_CLUSTER_API_URL`), and gatekeeper's peer list names
 * the relays to dial, each with a token for the link. Adding a relay changes the lists, never another relay's files.
 * The relay listens and dials with only the platform's wire version, so a peer or client of another generation is
 * refused loudly rather than negotiated down. Each dial binds its own ephemeral port (`[connect] bind`), which a
 * relay handing off to its replacement needs. Its stats count each session under the tier and label its grant names
 * (gatekeeper's callout), and each root reads its own view of them beneath it, at `<root>/.stats` (`roots`). Peer
 * links ping every `peerPingInterval`, so a crashed peer's routes are given up fast enough to fail over unnoticed.
 */
export function renderMoqRelayToml(nodeId: string, hostname: string): string {
  const listen = JSON.stringify(`[::]:${publicPort}`);
  const cert = JSON.stringify(containerCertPath);
  const key = JSON.stringify(containerKeyPath);
  const versions = JSON.stringify([MOQ_WIRE]);
  return `drain_timeout = ${JSON.stringify(drainTimeout)}

[runtime]
workers = "auto"

[handoff]
socket = ${JSON.stringify(`${containerRunDir}/handoff.sock`)}

[listen]
bind = ${listen}
version = ${versions}

[listen.tls]
cert = ${cert}
key = ${key}

[listen.reset]
secret = ${JSON.stringify(containerResetKeyPath)}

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

[limits.peer.quic]
ping_interval = ${JSON.stringify(peerPingInterval)}

[internal]
listen = "127.0.0.1:${internalPort}"
`;
}

function readAuthOrigin(value: string): string {
  const origin = readHttpsUrl(value, 'MoQ auth origin');
  if (new URL(origin).origin !== origin) throw new Error('MoQ auth origin must be an HTTPS origin without a path.');
  return origin;
}
