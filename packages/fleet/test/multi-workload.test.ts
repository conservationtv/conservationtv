import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as pulumi from '@pulumi/pulumi';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ComposeDeployment } from '../src/core/compose/deployment';
import { ComposeWorkload } from '../src/core/compose/workload';
import type { ComposeApp, ComposeWorkloadArgs, Machine, WorkloadTarget } from '../src/core/contracts';
import { planComposeApp } from '../src/core/compose/lifecycle';
import { MachineClaimLedger } from '../src/core/machines/claims';

interface CommandInputs {
  create: string;
  triggers: string[];
}

const inputs = new Map<string, CommandInputs>();

pulumi.runtime.setMocks({
  newResource: args => {
    inputs.set(args.name, args.inputs);
    return { id: `${args.name}-id`, state: args.inputs };
  },
  call: args => args.inputs
});

interface Registration {
  resource: pulumi.Resource;
  type: string;
  name: string;
  opts: pulumi.ResourceOptions;
}

let registrations: Registration[] = [];

beforeEach(() => {
  registrations = [];
  inputs.clear();
});

// Transformations are inherited by every descendant, so this sees exactly what each child was given.
const record: pulumi.ResourceTransformation = ({ resource, type, name, opts }) => {
  registrations.push({ resource, type, name, opts });
  return undefined;
};

describe('compose workloads on shared machines', () => {
  it('gives each workload its own ingress on a shared machine without collisions', async () => {
    const machine = fakeMachine('shared');
    const one = workload('one', { targets: [target(machine, 'one')], app: app('one', 8081) });
    const two = workload('two', { targets: [target(machine, 'two')], app: app('two', 8082) });
    await settle();

    const ingress = registrations.filter(registration => registration.type === 'fleet:core:MachineIngress');
    expect(ingress.map(registration => registration.name)).toEqual(['one-shared-ingress', 'two-shared-ingress']);
    expect(one.deployments[0].endpoints['one.http']).toMatchObject({ owner: 'one', port: 8081 });
    expect(await promiseOf(two.summary)).toEqual([
      {
        machine: 'shared',
        provider: 'test',
        region: 'test-1',
        hostname: 'two.example.test',
        address: '192.0.2.10',
        endpoints: two.deployments[0].endpoints
      }
    ]);
  });

  it('rejects listeners, paths and container names claimed by another workload', () => {
    const listener = fakeMachine('listener');
    workload('one', { targets: [target(listener, 'one')], app: app('one', 8080) });
    expect(() => workload('two', { targets: [target(listener, 'two')], app: app('two', 8080) })).toThrow(
      /listener "tcp:8080" is claimed by both "one-listener" and "two-listener"/
    );

    const path = fakeMachine('path');
    workload('one', { targets: [target(path, 'one')], app: app('same', 8081) });
    expect(() => workload('two', { targets: [target(path, 'two')], app: app('same', 8082) })).toThrow(
      /path "\/opt\/same\/docker-compose.yml"/
    );

    const container = fakeMachine('container');
    const named = (name: string, port: number): ComposeApp => {
      const base = app(name, port);
      return { ...base, services: { app: { ...base.services.app, container_name: 'shared' } } };
    };
    workload('one', { targets: [target(container, 'one')], app: named('one', 8081) });
    expect(() => workload('two', { targets: [target(container, 'two')], app: named('two', 8082) })).toThrow(
      /container "shared"/
    );
  });
});

describe('rollout ordering', () => {
  it('makes each serial deployment wait for the previous one and orders by priority', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map(id => fakeMachine(id));
    const serial = workload('serial', {
      targets: [target(a, 'a', 1), target(c, 'c'), target(b, 'b')],
      app: app('web', 8080),
      rollout: 'serial'
    });
    await settle();

    expect(serial.deployments.map(deployment => deployment.target.machine.id)).toEqual(['b', 'c', 'a']);
    const [first, second, third] = serial.deployments;
    expect(dependencies('serial-b')).not.toContain(first);
    expect(dependencies('serial-c')).toContain(first);
    expect(dependencies('serial-a')).toContain(second);
    // The predecessor is a component, so depending on it waits for all of its commands and health gates.
    expect(dependencies('serial-a-redeploy')).toContain(second);
    expect(dependencies('serial-a-files')).not.toContain(third);
  });

  it('runs parallel deployments independently', async () => {
    const parallel = workload('parallel', {
      targets: [target(fakeMachine('a'), 'a'), target(fakeMachine('b'), 'b')],
      app: app('web', 8080)
    });
    await settle();
    expect(dependencies('parallel-b-files')).not.toContain(parallel.deployments[0]);
  });

  it('forwards a workload dependsOn to every remote command', async () => {
    const upstream = new pulumi.ComponentResource('test:index:Upstream', 'upstream');
    workload(
      'gated',
      { targets: [target(fakeMachine('a'), 'a'), target(fakeMachine('b'), 'b')], app: app('web', 8080, true) },
      { dependsOn: [upstream] }
    );
    await settle();
    const commands = registrations.filter(registration => registration.type === 'command:remote:Command');
    expect(commands.map(command => command.name)).toEqual([
      'gated-a-files',
      'gated-a-redeploy',
      'gated-a-restart',
      'gated-a-step-migrate',
      'gated-b-files',
      'gated-b-redeploy',
      'gated-b-restart',
      'gated-b-step-migrate'
    ]);
    for (const { name } of commands) expect(dependencies(name)).toContain(upstream);
  });

  it('validates targets', () => {
    const machine = fakeMachine('one');
    expect(() => workload('empty', { targets: [], app: app('web', 8080) })).toThrow(/at least one target/);
    expect(() =>
      workload('twice', { targets: [target(machine, 'a'), target(machine, 'b')], app: app('web', 8080) })
    ).toThrow(/targets machine "one" twice/);
    expect(() =>
      workload('dup', {
        targets: [target(fakeMachine('a'), 'same'), { machine: fakeMachine('b'), hostname: 'SAME.example.test.' }],
        app: app('web', 8080)
      })
    ).toThrow(/hostname "same.example.test" twice/);
  });
});

describe('managed lifecycle', () => {
  it('writes files, redeploys, restarts on restart files only, then runs steps', async () => {
    new ComposeDeployment(
      'life',
      { target: target(fakeMachine('m', true), 'life'), app: app('web', 8080, true) },
      { transformations: [record] }
    );
    new ComposeDeployment(
      'renewed',
      { target: target(fakeMachine('n', true), 'renewed'), app: app('web', 8080, true, 'RENEWED KEY') },
      { transformations: [record] }
    );
    await settle();

    const files = command('life-files').create;
    expect(files).toMatch(/^sudo \/bin\/sh -s <<'__FLEET_SUDO__'/);
    for (const path of ['/opt/web/docker-compose.yml', '/etc/systemd/system/web.service', '/opt/web/certs/key.pem']) {
      expect(files).toContain(`base64 -d > '${path}'`);
    }
    expect(files).toContain("chmod 0600 '/opt/web/docker-compose.yml'");

    const redeploy = command('life-redeploy');
    expect(redeploy.create).toContain("cd '/opt/web'");
    expect(redeploy.create).toContain('docker compose up -d --force-recreate --remove-orphans');
    // Every other app keeps recreating in place.
    expect(redeploy.create).not.toContain('--no-recreate');
    expect(redeploy.create).not.toContain('docker wait');
    expect(redeploy.create).toContain("curl -fsS --max-time 2 'http://127.0.0.1:8080/health' | grep -Eq '^ok$'");
    expect(redeploy.create).toContain('docker compose logs --tail=100');

    const restart = command('life-restart');
    expect(restart.create).toContain('docker compose restart');
    // A changed restart-only file (a renewed key) restarts in place without triggering a redeploy.
    expect(command('renewed-redeploy').triggers).toEqual(redeploy.triggers);
    expect(command('renewed-restart').triggers).not.toEqual(restart.triggers);
    expect(dependencies('life-restart')).toContain(resourceNamed('life-redeploy'));
    expect(dependencies('life-step-migrate')).toContain(resourceNamed('life-restart'));

    const [, encodedCompose = ''] = /docker-compose.yml'.*?\n(.*?)\n__FLEET_FILE__/s.exec(files) ?? [];
    const compose = Buffer.from(encodedCompose, 'base64');
    expect(compose.toString()).toMatch(/^name: web\nservices:\n {2}app:/);
  });

  it('rejects malformed apps', () => {
    const reject = (overrides: Partial<ComposeApp>, message: RegExp) =>
      expect(
        () =>
          new ComposeDeployment('bad', {
            target: target(fakeMachine('m'), 'bad'),
            app: { ...app('web', 80), ...overrides }
          })
      ).toThrow(message);
    reject({ name: 'Web App' }, /sanitized name/);
    reject({ dir: 'opt/web' }, /absolute path/);
    reject({ files: [{ path: 'docker-compose.yml', content: 'x' }] }, /more than once/);
    reject({ files: [{ path: 'a', content: 'x', mode: '999' }] }, /invalid mode/);
    reject({ steps: [{ name: 'Not ok', script: 'true', triggers: [] }] }, /step "Not ok"/);
    reject({ health: [{ url: 'localhost:80' }] }, /HTTP\(S\) URL/);
    reject({ directories: [{ path: 'run', mode: '1777x' }] }, /directory "run" has invalid mode/);
  });

  it('writes replace files beside their target and renames them over it, and makes directories first', async () => {
    new ComposeDeployment(
      'atomic',
      {
        target: target(fakeMachine('m'), 'atomic'),
        app: {
          ...app('web', 8080),
          directories: [{ path: 'run', mode: '0750' }],
          files: [
            { path: 'app.toml', content: 'mode = 1' },
            { path: 'certs/key.pem', content: 'KEY', mode: '0600', onChange: 'none', write: 'replace' }
          ]
        }
      },
      { transformations: [record] }
    );
    await settle();
    const files = command('atomic-files').create;
    expect(files).toContain("install -d -m 0750 '/opt/web/run'");
    expect(files.indexOf("install -d -m 0750 '/opt/web/run'")).toBeLessThan(files.indexOf('base64 -d'));
    expect(files).toContain(
      [
        "base64 -d > '/opt/web/certs/key.pem.fleet-new' <<'__FLEET_FILE__'",
        Buffer.from('KEY').toString('base64'),
        '__FLEET_FILE__',
        "chmod 0600 '/opt/web/certs/key.pem.fleet-new'",
        "mv -f '/opt/web/certs/key.pem.fleet-new' '/opt/web/certs/key.pem'"
      ].join('\n')
    );
    // In-place files (a file mounted on its own is its inode) are still written over.
    expect(files).toContain("base64 -d > '/opt/web/app.toml' <<'__FLEET_FILE__'");
    expect(files).not.toContain('app.toml.fleet-new');
    // A `none` file is written and nothing restarts for it.
    expect(inputs.has('atomic-restart')).toBe(false);

    // The script itself renames into place, leaving no temporary file.
    const root = mkdtempSync(join(tmpdir(), 'fleet-files-'));
    try {
      const local = files.replaceAll("'/opt/web", `'${root}`).replaceAll("'/etc/systemd/system", `'${root}`);
      execFileSync('/bin/sh', ['-c', local]);
      expect(readFileSync(join(root, 'certs/key.pem'), 'utf8')).toBe('KEY');
      expect(spawnSync('test', ['-e', join(root, 'certs/key.pem.fleet-new')]).status).toBe(1);
      expect(spawnSync('test', ['-d', join(root, 'run')]).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('handoff rollout', () => {
  const handoffApp = (overrides: Partial<ComposeApp> = {}): ComposeApp => ({
    name: 'moq',
    rollout: 'handoff',
    services: {
      'relay-abcd1234': { image: 'example.invalid/relay@sha256:abc', labels: { 'tv.conservation.handoff': 'relay' } }
    },
    files: [{ path: 'certs/cert.pem', content: 'CERT', onChange: 'none', write: 'replace' }],
    health: [{ log: 'listening addr=.* kind="quic"' }, { url: 'http://127.0.0.1:9101/metrics', expect: '^# HELP' }],
    ...overrides
  });

  const redeployScript = async (name: string, overrides: Partial<ComposeApp> = {}) => {
    new ComposeDeployment(
      name,
      { target: target(fakeMachine(name), name), app: handoffApp(overrides) },
      { transformations: [record] }
    );
    await settle();
    return command(`${name}-redeploy`).create;
  };

  it('starts the new generation beside the old, gates on its own listener, then waits for the old one to exit', async () => {
    const script = await redeployScript('handoff');
    expect(script).toContain(
      "old=$(docker ps -q --no-trunc --filter 'label=com.docker.compose.project=moq' --filter 'label=tv.conservation.handoff=relay')"
    );
    expect(script).toContain("echo 'A previous handoff has not finished draining' >&2");
    expect(script).toContain('docker compose up -d --no-recreate');
    expect(script).not.toContain('--force-recreate');
    expect(script).toContain(
      `docker compose logs --no-log-prefix --since "$started" 'relay-abcd1234' 2>&1 | sed "s/$(printf '\\033')\\[[0-9;]*[A-Za-z]//g" | grep -Eq 'listening addr=.* kind="quic"'`
    );
    expect(script).toContain("curl -fsS --max-time 2 'http://127.0.0.1:9101/metrics' | grep -Eq '^# HELP'");
    expect(script).toContain('if ! code=$(timeout 60 docker wait "$container"); then');
    expect(script.trimEnd().endsWith('docker compose up -d --remove-orphans')).toBe(true);
    // Nothing restarts a handoff app in place.
    expect(inputs.has('handoff-restart')).toBe(false);
  });

  it('rejects apps that cannot run two generations side by side', () => {
    const plan = (overrides: Partial<ComposeApp>) => () => planComposeApp(handoffApp(overrides));
    const service = { image: 'example.invalid/relay@sha256:abc', labels: { 'tv.conservation.handoff': 'relay' } };
    expect(plan({ services: { a: service, b: service } })).toThrow(/exactly one service/);
    expect(plan({ services: { a: { image: 'example.invalid/relay@sha256:abc' } } })).toThrow(/label/);
    expect(plan({ services: { a: { ...service, container_name: 'relay' } } })).toThrow(/container name/);
    expect(plan({ files: [{ path: 'cert.pem', content: 'x', onChange: 'restart' }] })).toThrow(/restart it in place/);
  });

  describe('on a host', () => {
    const bin = mkdtempSync(join(tmpdir(), 'fleet-handoff-'));
    afterAll(() => rmSync(bin, { recursive: true, force: true }));
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    // docker answers from the environment and records every call; `timeout` expires when told to. The relay's line is
    // coloured, as moq-relay 0.22.1 prints it even into a pipe.
    stub(
      'docker',
      `echo "docker $*" >> "$CALLS"
case "$*" in
  "ps --filter label=com.docker.compose.project=moq --format"*) printf '%s' "$LEGACY" ;;
  "ps -q --no-trunc --filter label=com.docker.compose.project=moq --filter label=tv.conservation.handoff=relay") printf '%s' "$OLD" ;;
  "compose ps -q relay-abcd1234") echo "$CURRENT" ;;
  "inspect -f {{.State.Running}}"*) echo true ;;
  "inspect -f {{.State.StartedAt}}"*) echo 2026-12-10T00:00:00Z ;;
  "compose logs --no-log-prefix --since 2026-12-10T00:00:00Z relay-abcd1234") printf '%s\\n' '\x1b[32m INFO\x1b[0m \x1b[2mmoq_relay::relay\x1b[0m\x1b[2m:\x1b[0m listening \x1b[3maddr\x1b[0m\x1b[2m=\x1b[0m[::]:443 \x1b[3mkind\x1b[0m\x1b[2m=\x1b[0m"quic"' ;;
  "inspect -f {{index .Config.Labels \\"com.docker.compose.config-hash\\"}}"*) echo "$RUNNING_HASH" ;;
  "compose config --hash relay-abcd1234") echo "relay-abcd1234 $WANTED_HASH" ;;
  "wait "*) echo "$EXIT_CODE" ;;
esac`
    );
    stub('timeout', `echo "timeout $*" >> "$CALLS"\n[ -z "$EXPIRE" ] || exit 124\nshift\nexec "$@"`);
    stub('curl', 'echo "# HELP moq_relay_sessions"');
    stub('systemctl', 'true');

    const run = async (env: Record<string, string>) => {
      const script = (await redeployScript(`host-${Math.random().toString(36).slice(2, 8)}`)).replace(
        "cd '/opt/moq'",
        `cd '${bin}'`
      );
      const calls = join(bin, `calls-${Math.random().toString(36).slice(2)}`);
      writeFileSync(calls, '');
      const result = spawnSync('/bin/sh', ['-c', script], {
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          CALLS: calls,
          LEGACY: '',
          OLD: '',
          CURRENT: 'new',
          EXPIRE: '',
          EXIT_CODE: '0',
          RUNNING_HASH: 'abc',
          WANTED_HASH: 'abc',
          ...env
        }
      });
      return { status: result.status, stderr: result.stderr, calls: readFileSync(calls, 'utf8').trim().split('\n') };
    };

    it('hands over from the old generation and clears it away once it exits', async () => {
      const { status, calls } = await run({ OLD: 'old' });
      expect(status).toBe(0);
      const order = ['compose up -d --no-recreate', 'compose logs', 'timeout 60 docker wait old', 'docker wait old'];
      const at = order.map(fragment => calls.findIndex(call => call.includes(fragment)));
      expect(at.every(index => index >= 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
      expect(calls.at(-1)).toBe('docker compose up -d --remove-orphans');
    });

    it('waits for nothing when the generation did not change, and starts cold on a fresh host', async () => {
      for (const env of [{ OLD: 'same', CURRENT: 'same' }, { OLD: '' }]) {
        const { status, calls } = await run(env);
        expect(status).toBe(0);
        expect(calls.some(call => call.includes('wait'))).toBe(false);
        expect(calls).toContain('docker compose up -d --no-recreate');
      }
    });

    it('fails loudly when the old generation exits with an error rather than draining, which Docker would restart', async () => {
      const { status, stderr, calls } = await run({ OLD: 'old', EXIT_CODE: '137' });
      expect(status).toBe(1);
      expect(stderr).toContain('The generation handed off (old) exited with status 137 rather than draining cleanly');
      expect(calls).toContain('docker logs --tail=100 old');
      expect(calls).not.toContain('docker compose up -d --remove-orphans');
    });

    it('asks for a generation bump when the service changed but kept its generation', async () => {
      const changed = await run({ OLD: 'same', CURRENT: 'same', RUNNING_HASH: 'abc', WANTED_HASH: 'def' });
      expect(changed.status).toBe(1);
      expect(changed.stderr).toContain('relay-abcd1234 changed but kept its generation');
      expect(changed.stderr).toContain('bump its generation');
      expect(changed.calls).not.toContain('docker compose up -d --remove-orphans');
      // Unchanged, it passes cleanly; a new generation is not compared, since it was just started from the definition.
      const unchanged = await run({ OLD: 'same', CURRENT: 'same' });
      expect(unchanged.status).toBe(0);
      expect(unchanged.calls.some(call => call.includes('compose config --hash'))).toBe(true);
      const handedOff = await run({ OLD: 'old', RUNNING_HASH: 'abc', WANTED_HASH: 'def' });
      expect(handedOff.status).toBe(0);
      expect(handedOff.calls.some(call => call.includes('compose config --hash'))).toBe(false);
    });

    it('refuses to start a third generation while one is still draining', async () => {
      const { status, stderr, calls } = await run({ OLD: 'a\nb' });
      expect(status).toBe(1);
      expect(stderr).toContain('A previous handoff has not finished draining');
      expect(calls.some(call => call.includes('compose up'))).toBe(false);
    });

    it('fails loudly, killing nothing, when the old generation outlasts the bounded wait', async () => {
      const { status, stderr, calls } = await run({ OLD: 'old', EXPIRE: '1' });
      expect(status).toBe(1);
      expect(stderr).toContain('The generation handed off (old) did not exit within 60s');
      expect(calls.some(call => /docker (kill|stop|rm)/.test(call))).toBe(false);
      expect(calls).not.toContain('docker compose up -d --remove-orphans');
    });

    it('stops a container from before handoff first, since it has no sockets to hand on', async () => {
      const { status, calls } = await run({ LEGACY: 'legacy \nold relay\n', OLD: 'old' });
      expect(status).toBe(0);
      expect(calls).toContain('docker stop legacy');
      expect(calls).not.toContain('docker stop old');
      expect(calls.indexOf('docker stop legacy')).toBeLessThan(calls.indexOf('docker compose up -d --no-recreate'));
    });
  });
});

function workload(name: string, args: ComposeWorkloadArgs, opts: pulumi.ComponentResourceOptions = {}) {
  return new ComposeWorkload(name, args, { ...opts, transformations: [record] });
}

function app(name: string, port: number, full = false, key = 'KEY'): ComposeApp {
  return {
    name,
    services: { app: { image: 'example.invalid/app@sha256:abc' } },
    endpoints: {
      [`${name}.http`]: { service: 'app', port, transport: 'tcp', visibility: 'public', scheme: 'http' }
    },
    ...(full && {
      files: [
        { path: 'app.toml', content: 'mode = 1' },
        { path: 'certs/key.pem', content: key, mode: '0600', onChange: 'restart' }
      ],
      health: [{ url: `http://127.0.0.1:${port}/health`, expect: '^ok$' }],
      steps: [{ name: 'migrate', script: 'docker compose exec app migrate', triggers: ['v1'] }]
    })
  };
}

function target(machine: Machine, label: string, priority?: number): WorkloadTarget {
  return { machine, hostname: `${label}.example.test`, priority };
}

function fakeMachine(id: string, sudo = false): Machine {
  return {
    id,
    displayName: id,
    provider: 'test',
    region: 'test-1',
    hostname: `${id}.machines.example.test`,
    address: pulumi.output('192.0.2.10'),
    connection: pulumi.output({ host: '192.0.2.10', user: 'deploy' }),
    sudo,
    ready: new pulumi.ComponentResource('test:index:Ready', `${id}-${Math.random()}`),
    firewall: { kind: 'openstack', securityGroupId: pulumi.output(`${id}-sg`), region: 'test-1' },
    claims: new MachineClaimLedger(id)
  };
}

function dependencies(name: string): pulumi.Resource[] {
  const dependsOn = registrations.find(registration => registration.name === name)?.opts.dependsOn;
  return [dependsOn].flat(Infinity).filter(pulumi.Resource.isInstance);
}

function command(name: string): CommandInputs {
  const recorded = inputs.get(name);
  if (!recorded) throw new Error(`No command named ${name} was registered.`);
  return recorded;
}

function resourceNamed(name: string): pulumi.Resource | undefined {
  return registrations.find(registration => registration.name === name)?.resource;
}

function promiseOf<T>(output: pulumi.Output<T>): Promise<T> {
  return new Promise(resolve => output.apply(resolve));
}

async function settle(): Promise<void> {
  await Promise.all(registrations.map(registration => promiseOf(registration.resource.urn)));
}
