import { describe, expect, it } from 'vitest';
import * as pulumi from '@pulumi/pulumi';
import { parse } from 'smol-toml';
import * as yaml from 'yaml';
import type { ComposeApp } from '../src/core/contracts';
import { planComposeApp } from '../src/core/compose/lifecycle';
import { renderCloudInitYaml } from '../src/core/machines/cloudInit';
import { normalizeHostnameRoute } from '../src/core/services/cloudflareMesh';
import { MOQ_RELAY_IMAGE, MOQ_WIRE } from '@conservationtv/moq-generation';
import {
  MOQ_LISTENING_LOG,
  moqRelayApp,
  moqRelayGeneration,
  renderMoqRelayToml,
  type MoqRelayAppArgs
} from '../src/moq/relayApp';
import { IROH_RELAY_IMAGE, irohRelayApp, renderIrohRelayToml, type IrohRelayAppArgs } from '../src/iroh/relayApp';

const tls = { fullchainPem: pulumi.output('public-cert'), privateKeyPem: pulumi.secret('public-key') };

function valueOf<T>(input: pulumi.Input<T>): Promise<T> {
  return new Promise(resolve => pulumi.output(input).apply(resolve));
}

/** A handoff app's one service: its generation's name and definition. */
function onlyService(app: ComposeApp) {
  const [entry, ...rest] = Object.entries(app.services);
  if (!entry || rest.length) throw new Error('Expected exactly one service');
  return entry;
}

function fileAt(app: ComposeApp, path: string) {
  const file = app.files?.find(candidate => candidate.path === path);
  if (!file) throw new Error(`No file at ${path}`);
  return file;
}

describe('MoQ relay app', () => {
  const args: MoqRelayAppArgs = {
    nodeId: 'relay',
    hostname: 'relay.example.test',
    tls,
    auth: { origin: 'https://auth.example.test', token: 'e'.repeat(64) },
    resetSecret: 'a1'.repeat(32)
  };
  const generationOf = (app: ComposeApp) => onlyService(app)[0].replace(/^relay-/u, '');
  const withAuth = (auth: Partial<MoqRelayAppArgs['auth']>) =>
    moqRelayApp({ ...args, auth: { ...args.auth, ...auth } });

  it('renders a cluster node with no static peers, cluster token, client certificate or auth credential', () => {
    const config = parse(renderMoqRelayToml('na-east', 'na-east.nodes.moq.example.test'));
    expect(config.auth).toBeUndefined();
    expect(config.cluster).toEqual({ node: 'https://na-east.nodes.moq.example.test/', tier: 'cluster' });
    expect(config.listen).toEqual({
      bind: '[::]:443',
      version: [MOQ_WIRE],
      tls: { cert: '/etc/moq/certs/public/node/fullchain.pem', key: '/etc/moq/certs/public/node/privkey.pem' },
      reset: { secret: '/etc/moq/secrets/reset-key' }
    });
    expect(config.connect).toEqual({ version: [MOQ_WIRE], bind: '[::]:0' });
    expect(config.web).toEqual({
      https: {
        listen: '[::]:443',
        cert: '/etc/moq/certs/public/node/fullchain.pem',
        key: '/etc/moq/certs/public/node/privkey.pem'
      }
    });
    expect(config.internal).toEqual({ listen: '127.0.0.1:9101' });
  });

  it('drains on every stop and hands its sockets to the next generation over the shared run directory', () => {
    const config = parse(renderMoqRelayToml('na-east', 'na-east.nodes.moq.example.test'));
    expect(config.drain_timeout).toBe('10s');
    // Handoff needs the per-thread QUIC workers; pinning and io_uring stay off on shared hosts.
    expect(config.runtime).toEqual({ workers: 'auto' });
    expect(config.handoff).toEqual({ socket: '/run/moq-relay/handoff.sock' });
  });

  it('pings its peers every 500 ms, so a crashed peer is given up within a second rather than ~6 s', () => {
    const config = parse(renderMoqRelayToml('na-east', 'na-east.nodes.moq.example.test'));
    expect(config.limits).toEqual({ peer: { quic: { ping_interval: '500ms' } } });
  });

  it("publishes the node's stats, bucketed by organisation, with each root's own view mounted beneath it", () => {
    const config = parse(renderMoqRelayToml('na-east', 'na-east.nodes.moq.example.test'));
    expect(config.stats).toEqual({ enabled: true, node: 'na-east', roots: true, depth: 2 });
  });

  it('renders the same configuration for every relay but its own names', () => {
    const anonymised = (nodeId: string, hostname: string) =>
      renderMoqRelayToml(nodeId, hostname).replaceAll(nodeId, '<node>').replaceAll(hostname, '<host>');
    expect(anonymised('na-east', 'na-east.nodes.moq.example.test')).toBe(
      anonymised('eu-west', 'eu-west.nodes.moq.example.test')
    );
  });

  it('runs the pinned relay image as root, which binds port 443 on the host network', async () => {
    const [, relay] = onlyService(moqRelayApp(args));
    expect(await valueOf(pulumi.output(relay))).toMatchObject({
      image: MOQ_RELAY_IMAGE,
      user: '0:0',
      network_mode: 'host'
    });
  });

  it('rolls out by handoff: a drained relay exits 0, so only a crash restarts it, and Docker outwaits its drain', () => {
    const app = moqRelayApp(args);
    const [, relay] = onlyService(app);
    expect(app.rollout).toBe('handoff');
    expect(relay).toMatchObject({
      restart: 'on-failure',
      stop_grace_period: '20s',
      labels: { 'tv.conservation.handoff': 'relay' }
    });
    expect(relay.container_name).toBeUndefined();
    expect(app.directories).toEqual([{ path: 'run', mode: '0750' }]);
  });

  it('names its service and configuration file by generation: the image, the configuration and an explicit bump', () => {
    const app = moqRelayApp(args);
    const generation = generationOf(app);
    expect(generation).toBe(moqRelayGeneration(MOQ_RELAY_IMAGE, renderMoqRelayToml('relay', 'relay.example.test')));
    expect(generation).toMatch(/^[0-9a-f]{8}$/u);
    expect(app.files?.[0]?.path).toBe(`/opt/moq/relay-${generation}.toml`);
    for (const endpoint of Object.values(app.endpoints ?? {})) expect(endpoint.service).toBe(`relay-${generation}`);

    // Same inputs, same generation: a release that changes nothing about the relay hands nothing over.
    expect(generationOf(moqRelayApp(args))).toBe(generation);
    // Secrets are not hashed: a rotated auth key or reset secret needs the explicit bump.
    expect(generationOf(withAuth({ token: 'f'.repeat(64) }))).toBe(generation);
    expect(generationOf(moqRelayApp({ ...args, resetSecret: 'b2'.repeat(32) }))).toBe(generation);
    const changed = [
      moqRelayApp({ ...args, image: 'example.invalid/relay@sha256:abc' }),
      moqRelayApp({ ...args, hostname: 'other.example.test' }),
      moqRelayApp({ ...args, generation: '2' })
    ].map(generationOf);
    expect(new Set([generation, ...changed]).size).toBe(4);
  });

  it('prunes the configurations of generations that have exited, after the handoff', () => {
    const app = moqRelayApp(args);
    const generation = generationOf(app);
    expect(app.steps).toEqual([
      {
        name: 'prune-generations',
        script: `find . -maxdepth 1 -type f \\( -name 'relay.toml' -o -name 'relay-*.toml' \\) ! -name 'relay-${generation}.toml' -delete`,
        triggers: [generation]
      }
    ]);
  });

  it('writes no cluster secret: peers present per-link tokens from the peer list', () => {
    const app = moqRelayApp(args);
    const generation = generationOf(app);
    expect(app.files?.map(file => file.path)).toEqual([
      `/opt/moq/relay-${generation}.toml`,
      '/opt/moq/certs/public/node/fullchain.pem',
      '/opt/moq/certs/public/node/privkey.pem',
      '/opt/moq/secrets/reset-key'
    ]);
    // The configuration is mounted by inode, so each generation mounts its own file; the rest are directories.
    expect(onlyService(app)[1].volumes).toEqual([
      `/opt/moq/relay-${generation}.toml:/etc/moq/relay.toml:ro`,
      '/opt/moq/certs:/etc/moq/certs:ro',
      '/opt/moq/secrets:/etc/moq/secrets:ro',
      '/opt/moq/run:/run/moq-relay'
    ]);
  });

  it('keeps the reset secret private and secret, renamed into place', async () => {
    const key = fileAt(moqRelayApp(args), '/opt/moq/secrets/reset-key');
    expect(key).toMatchObject({ mode: '0600', onChange: 'none', write: 'replace' });
    expect(await pulumi.isSecret(pulumi.output(key.content))).toBe(true);
    expect(await valueOf(key.content)).toBe('a1'.repeat(32));
  });

  it('passes the auth key as secret callback credentials in the compose environment', async () => {
    const authUrl = (app: ComposeApp) => pulumi.output(onlyService(app)[1].environment).apply(env => env.MOQ_AUTH_URL);
    const current = authUrl(moqRelayApp(args));
    expect(await pulumi.isSecret(current)).toBe(true);
    expect(await valueOf(current)).toBe(`https://moq-relay:${'e'.repeat(64)}@auth.example.test/relays/moq/admission`);
    expect(await valueOf(authUrl(withAuth({ token: 'f'.repeat(64) })))).toContain('f'.repeat(64));
    expect(() => withAuth({ origin: 'https://auth.example.test/path' })).toThrow(/origin without a path/);
  });

  it('passes the peer-list URL, for its own node and with the same credentials, as a secret in the environment', async () => {
    const peersUrl = (app: ComposeApp) =>
      pulumi.output(onlyService(app)[1].environment).apply(env => env.MOQ_CLUSTER_API_URL);
    const current = peersUrl(moqRelayApp(args));
    expect(await pulumi.isSecret(current)).toBe(true);
    expect(await valueOf(current)).toBe(
      `https://moq-relay:${'e'.repeat(64)}@auth.example.test/relays/moq/peers?node=relay`
    );
    expect(await valueOf(peersUrl(withAuth({ token: 'f'.repeat(64) })))).toContain('f'.repeat(64));
    expect(await valueOf(peersUrl(moqRelayApp({ ...args, nodeId: 'eu west' })))).toMatch(/\?node=eu\+west$/u);
  });

  it('reloads renewed certificates without a restart, and health-gates on the new QUIC listener', () => {
    const app = moqRelayApp(args);
    expect(fileAt(app, '/opt/moq/certs/public/node/fullchain.pem')).toMatchObject({
      onChange: 'none',
      write: 'replace'
    });
    expect(fileAt(app, '/opt/moq/certs/public/node/privkey.pem')).toMatchObject({
      mode: '0600',
      onChange: 'none',
      write: 'replace'
    });
    expect(planComposeApp(app).files.some(file => file.onChange === 'restart')).toBe(false);
    expect(app.health).toEqual([
      { log: 'listening addr=.* kind="quic"' },
      { url: 'http://127.0.0.1:9101/health' },
      { url: 'http://127.0.0.1:9101/metrics', expect: '^# HELP moq_relay_' }
    ]);
    // The relay prints the field quoted, for a socket taken over and for one bound cold.
    const listening = new RegExp(MOQ_LISTENING_LOG, 'u');
    expect(listening.test('INFO moq_relay::relay: listening addr=[::]:443 kind="quic"')).toBe(true);
    expect(listening.test('INFO moq_relay::relay: listening addr=[::]:443 kind=quic')).toBe(false);
    expect(listening.test('INFO moq_relay::web: listening addr=[::]:443 kind="http"')).toBe(false);
  });
});

describe('Iroh relay app', () => {
  const args: IrohRelayAppArgs = {
    admission: { url: 'https://gatekeeper.example.test/relays/iroh/admission', token: 'callback-token' },
    tls
  };

  it('renders HTTP admission with the expected listener and TLS configuration', () => {
    const admissionUrl = 'https://gatekeeper.example.test/relays/iroh/admission';
    const config = parse(renderIrohRelayToml(admissionUrl));
    expect(config.access).toEqual({ http: { url: admissionUrl } });
    expect(config.tls).toMatchObject({
      cert_mode: 'Manual',
      https_bind_addr: '[::]:443',
      quic_bind_addr: '[::]:7842'
    });
    expect(config.metrics_bind_addr).toBe('[::]:9090');

    const sharedNodeConfig = parse(renderIrohRelayToml(admissionUrl, { https: 8443 }));
    expect(sharedNodeConfig.tls).toMatchObject({ https_bind_addr: '[::]:8443' });
    expect(() => renderIrohRelayToml(admissionUrl, { https: 9090 })).toThrow(/TCP ports must be distinct/);
  });

  it('keeps the callback token secret in the compose environment and requires HTTPS admission', async () => {
    const services = pulumi.output(irohRelayApp(args).services);
    expect(await pulumi.isSecret(services)).toBe(true);
    const compose = yaml.parseDocument(yaml.stringify(await valueOf(services)));
    expect(compose.getIn(['relay', 'image'])).toBe(IROH_RELAY_IMAGE);
    expect(compose.getIn(['relay', 'environment', 'IROH_RELAY_HTTP_BEARER_TOKEN'])).toBe('callback-token');
    expect(compose.getIn(['relay', 'environment', 'IROH_RELAY_ACCESS_TOKEN'])).toBeUndefined();

    const rotated = await valueOf(
      irohRelayApp({ ...args, admission: { ...args.admission, token: 'rotated' } }).services
    );
    expect(
      yaml.parseDocument(yaml.stringify(rotated)).getIn(['relay', 'environment', 'IROH_RELAY_HTTP_BEARER_TOKEN'])
    ).toBe('rotated');
    expect(() =>
      irohRelayApp({ ...args, admission: { ...args.admission, url: 'http://gatekeeper.example.test/admission' } })
    ).toThrow(/HTTPS/);
  });

  it('restarts on certificate renewal and follows port overrides into endpoints and health', () => {
    const app = irohRelayApp({ ...args, ports: { https: 8443, metrics: 9191 } });
    expect(fileAt(app, '/opt/iroh/certs/fullchain.pem').onChange).toBe('restart');
    expect(fileAt(app, '/opt/iroh/certs/privkey.pem')).toMatchObject({ mode: '0600', onChange: 'restart' });
    expect(app.endpoints?.['iroh.https']).toMatchObject({ port: 8443, visibility: 'public' });
    expect(app.health).toEqual([{ url: 'http://127.0.0.1:9191/metrics' }]);
  });

  it('rejects non-HTTP callback URLs, embedded credentials and fragments', () => {
    expect(() => renderIrohRelayToml('file:///tmp/admission')).toThrow(/HTTP/);
    expect(() => renderIrohRelayToml('https://user:password@example.test/admission')).toThrow(/credentials/);
    expect(() => renderIrohRelayToml('https://example.test/admission#fragment')).toThrow(/fragment/);
    expect(parse(renderIrohRelayToml('http://127.0.0.1:8080/relays/iroh/admission')).access).toEqual({
      http: { url: 'http://127.0.0.1:8080/relays/iroh/admission' }
    });
  });
});

describe('host renderers', () => {
  it('plans the compose file, systemd unit and app files as host claims', () => {
    const plan = planComposeApp({
      name: 'example',
      services: { app: { image: 'example@sha256:abc', container_name: 'example-app' } },
      files: [{ path: 'config.json', content: '{}' }]
    });
    expect(plan.files.map(file => [file.path, file.mode, file.onChange])).toEqual([
      ['/opt/example/docker-compose.yml', '0600', 'redeploy'],
      ['/etc/systemd/system/example.service', '0644', 'redeploy'],
      ['/opt/example/config.json', '0644', 'redeploy']
    ]);
    expect(plan.containerNames).toEqual(['example-app']);
    expect(plan.warnings).toEqual([]);
    const unit = String(plan.files[1].content);
    expect(unit).toContain('After=docker.service network-online.target');
    expect(unit).toContain('WorkingDirectory=/opt/example');
    expect(unit).toContain('ExecStart=/usr/bin/docker compose up -d --remove-orphans');
  });

  it('warns about mutable images', () => {
    const plan = planComposeApp({ name: 'example', services: { app: { image: 'example/app' } } });
    expect(plan.warnings).toEqual([expect.stringContaining('mutable image reference (example/app)')]);
  });

  it('renders the Ubuntu/Docker cloud-init profile', () => {
    const rendered = renderCloudInitYaml({
      hostname: 'na-east',
      fqdn: 'na-east.nodes.example.test',
      ssh: { port: 2222, allowedCidrs: ['192.0.2.0/24'] },
      sshAuthorizedKeys: ['ssh-rsa AAAA test'],
      extraPackages: ['jq']
    });
    const document = yaml.parseDocument(rendered);
    expect(document.get('hostname')).toBe('na-east');
    expect(document.get('fqdn')).toBe('na-east.nodes.example.test');
    expect(document.toJS().packages).toEqual(['jq']);
    expect(rendered).toContain('Port 2222');
    expect(rendered).toContain('PasswordAuthentication no');
    expect(rendered).toContain('docker-compose-plugin');
    expect(rendered).toContain('ssh-rsa AAAA test');
  });

  it('normalizes valid Mesh hostname routes and rejects unsupported wildcards', () => {
    expect(normalizeHostnameRoute('*.Internal.Example.Test.')).toBe('*.internal.example.test');
    expect(() => normalizeHostnameRoute('api-*.example.test')).toThrow(/wildcard|Invalid/);
    expect(() => normalizeHostnameRoute('*.*.example.test')).toThrow(/wildcard/);
  });
});
