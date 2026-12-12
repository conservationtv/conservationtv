import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { remote, type types as commandTypes } from '@pulumi/command';
import * as pulumi from '@pulumi/pulumi';
import * as yaml from 'yaml';
import type {
  ComposeApp,
  ComposeMapping,
  ComposeValue,
  FileChangePolicy,
  HealthCheck,
  RemoteDirectory,
  RemoteFile
} from '../contracts';
import { sanitizeName } from '../naming';
import { shellQuote } from '../shell';
import { mutableImageWarning } from '../validate';

const COMPOSE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const FILE_MODE = /^0?[0-7]{3}$/;
const HEALTH_ATTEMPTS = 30;
/** How long a handed-off generation may take to drain and exit: past its own drain window, with room to spare. */
const HANDOFF_EXIT_SECONDS = 60;

/** The label every generation of a `handoff` app's service carries, with the same value: how the lifecycle finds them. */
export const HANDOFF_LABEL = 'tv.conservation.handoff';

interface ManagedFile {
  /** Absolute. */
  path: string;
  content: pulumi.Input<string>;
  mode: string;
  onChange: FileChangePolicy;
  write: NonNullable<RemoteFile['write']>;
}

interface ManagedDirectory {
  /** Absolute. */
  path: string;
  mode: string;
}

/** A `handoff` app's one service, at this generation. */
interface HandoffService {
  service: string;
  /** `HANDOFF_LABEL`'s value, the same for every generation. */
  label: string;
}

/** Everything the managed lifecycle will do for an app, decided at plan time. */
interface ComposePlan {
  name: string;
  dir: string;
  /** The compose file, the systemd unit, then the app's own files. */
  files: ManagedFile[];
  directories: ManagedDirectory[];
  containerNames: string[];
  warnings: string[];
  health: HealthCheck[];
  steps: NonNullable<ComposeApp['steps']>;
  /** Set when the app rolls out by `handoff`; otherwise it is recreated in place. */
  handoff?: HandoffService;
}

interface RemoteTarget {
  connection: pulumi.Input<commandTypes.input.remote.ConnectionArgs>;
  sudo: boolean;
  /** The machine's `installation`: every command runs again when it changes. */
  installation?: pulumi.Input<string>;
}

/** Validates `app` and decides, at plan time, every file, claim and check the lifecycle will use. */
export function planComposeApp(app: ComposeApp): ComposePlan {
  const dir = appDir(app);
  if (!Object.keys(app.services).length) throw new Error(`Compose app "${app.name}" declares no services.`);
  assertComposeNames(app.name, 'service', app.services);
  assertComposeNames(app.name, 'volume', app.volumes ?? {});
  assertStepNames(app);
  assertHealthUrls(app);

  const services = Object.entries(app.services);
  const files = managedFiles(app, dir);
  return {
    name: app.name,
    dir,
    files,
    directories: (app.directories ?? []).map(directory => appDirectory(app.name, dir, directory)),
    containerNames: services.flatMap(([, service]) => plainString(service.container_name) ?? []),
    warnings: services.flatMap(([service, definition]) => {
      const image = plainString(definition.image);
      return (image && mutableImageWarning(image, `Compose app "${app.name}" service "${service}"`)) || [];
    }),
    health: app.health ?? [],
    steps: app.steps ?? [],
    handoff: app.rollout === 'handoff' ? handoffService(app, files) : undefined
  };
}

/**
 * A `handoff` app runs one service, renamed for each generation, so two generations can run side by side: it carries
 * `HANDOFF_LABEL` and no fixed container name. Nothing restarts it in place, which would cut every session on it.
 */
function handoffService(app: ComposeApp, files: readonly ManagedFile[]): HandoffService {
  // Each refusal is one way two generations could not run side by side, or one would be cut in place.
  const services = Object.entries(app.services);
  const [entry] = services;
  if (services.length !== 1 || !entry) {
    throw new Error(`Compose app "${app.name}" rolls out by handoff, so it must declare exactly one service.`);
  }
  const [service, definition] = entry;
  const labels = definition.labels;
  const value = isMapping(labels) ? plainString(labels[HANDOFF_LABEL]) : undefined;
  if (!value) {
    throw new Error(`Compose app "${app.name}" service "${service}" must carry the "${HANDOFF_LABEL}" label.`);
  }
  if (definition.container_name !== undefined) {
    throw new Error(`Compose app "${app.name}" service "${service}" cannot fix its container name and hand off.`);
  }
  if (files.some(file => file.onChange === 'restart')) {
    throw new Error(`Compose app "${app.name}" rolls out by handoff, so no file may restart it in place.`);
  }
  return { service, label: value };
}

/** The app's absolute directory (default `/opt/<name>`), after checking the name is already sanitized. */
function appDir(app: ComposeApp): string {
  if (!app.name || sanitizeName(app.name) !== app.name) {
    throw new Error(`Compose app name "${app.name}" must already be a sanitized name.`);
  }
  const dir = app.dir ?? `/opt/${app.name}`;
  if (!posix.isAbsolute(dir) || posix.normalize(dir) === '/') {
    throw new Error(`Compose app "${app.name}" directory must be an absolute path below /, got "${dir}".`);
  }
  return dir;
}

// The compose file and unit come first so they are always redeploy triggers; app paths resolve against `dir`.
function managedFiles(app: ComposeApp, dir: string): ManagedFile[] {
  const compose = pulumi
    .output({ name: app.name, services: app.services, volumes: app.volumes })
    .apply(value => yaml.stringify(value));
  const files: ManagedFile[] = [
    {
      path: posix.join(dir, 'docker-compose.yml'),
      content: compose,
      mode: '0600',
      onChange: 'redeploy',
      write: 'in-place'
    },
    {
      path: `/etc/systemd/system/${app.name}.service`,
      content: systemdUnit(app.name, dir),
      mode: '0644',
      onChange: 'redeploy',
      write: 'in-place'
    },
    ...(app.files ?? []).map(file => appFile(app.name, dir, file))
  ];
  const paths = new Set<string>();
  for (const { path } of files) {
    if (paths.has(path)) throw new Error(`Compose app "${app.name}" writes "${path}" more than once.`);
    paths.add(path);
  }
  return files;
}

/** An app's file with its defaults: mode `0644`, a redeploy on change, written in place. */
function appFile(app: string, dir: string, file: RemoteFile): ManagedFile {
  const mode = file.mode ?? '0644';
  if (!FILE_MODE.test(mode)) throw new Error(`Compose app "${app}" file "${file.path}" has invalid mode ${mode}.`);
  return {
    path: posix.resolve(dir, file.path),
    content: file.content,
    mode,
    onChange: file.onChange ?? 'redeploy',
    write: file.write ?? 'in-place'
  };
}

function appDirectory(app: string, dir: string, directory: RemoteDirectory): ManagedDirectory {
  const mode = directory.mode ?? '0755';
  if (!FILE_MODE.test(mode)) {
    throw new Error(`Compose app "${app}" directory "${directory.path}" has invalid mode ${mode}.`);
  }
  return { path: posix.resolve(dir, directory.path), mode };
}

/** Step names become resource names, so each must be sanitized and unique within the app. */
function assertStepNames(app: ComposeApp): void {
  const names = new Set<string>();
  for (const { name } of app.steps ?? []) {
    if (!name || sanitizeName(name) !== name || names.has(name)) {
      throw new Error(`Compose app "${app.name}" step "${name}" must be a unique, sanitized name.`);
    }
    names.add(name);
  }
}

/**
 * Create the remote commands for a planned app, all under `opts` (which carries the parent and
 * every upstream dependency). Resource names and trigger sets:
 * - `${name}-files`: writes every file in one script; re-runs whenever any content, path or mode changes.
 * - `${name}-redeploy`: daemon-reload, enable the unit, pull, recreate (or, for a `handoff` app, start the new
 *   generation beside the old and wait for the old to drain), health gate; triggered by every `redeploy` file (always
 *   including the compose file and unit).
 * - `${name}-restart`: only when the app has `restart` files; restart in place, health gate; triggered
 *   by those files only, after the redeploy.
 * - `${name}-step-${step.name}`: each step in order, after everything above.
 */
export function deployComposePlan(
  name: string,
  plan: ComposePlan,
  target: RemoteTarget,
  opts: pulumi.CustomResourceOptions
): remote.Command[] {
  const after = (...resources: pulumi.Resource[]) => pulumi.mergeOptions(opts, { dependsOn: resources });
  const command = (
    suffix: string,
    script: pulumi.Input<string>,
    triggers: pulumi.Input<unknown>[],
    deps: remote.Command[]
  ) => {
    const remoteScript = pulumi.output(script).apply(body => asRemoteScript(body, target.sudo));
    return new remote.Command(
      `${name}-${suffix}`,
      {
        connection: target.connection,
        create: remoteScript,
        update: remoteScript,
        // A machine without an installation keeps the digest it always had.
        triggers: digest(target.installation === undefined ? triggers : [...triggers, target.installation])
      },
      after(...deps)
    );
  };
  const contentsFor = (policy: FileChangePolicy) =>
    plan.files.filter(file => file.onChange === policy).map(file => file.content);

  const files = command('files', fileManifest(plan.files, plan.directories), [], []);
  const health = healthGate(plan.health);
  const redeploy = command(
    'redeploy',
    inDir(
      plan.dir,
      [
        'systemctl daemon-reload',
        `systemctl enable ${shellQuote(`${plan.name}.service`)}`,
        'docker compose pull',
        plan.handoff
          ? handoffRollout(plan.name, plan.handoff, plan.health)
          : `docker compose up -d --force-recreate --remove-orphans\n${health}`
      ].join('\n')
    ),
    contentsFor('redeploy'),
    [files]
  );
  const lifecycle = [files, redeploy];
  const restartContents = contentsFor('restart');
  if (restartContents.length) {
    lifecycle.push(
      command('restart', inDir(plan.dir, `docker compose restart\n${health}`), restartContents, [files, redeploy])
    );
  }
  for (const step of plan.steps) {
    const script = pulumi.output(step.script).apply(body => inDir(plan.dir, body));
    lifecycle.push(command(`step-${step.name}`, script, step.triggers, [...lifecycle]));
  }
  return lifecycle;
}

/**
 * Collapse trigger values into one digest so state records a hash rather than file contents, and so
 * secrets that are still unknown during preview travel as a single top-level value: the engine cannot
 * serialize unknown secrets nested inside a triggers list.
 */
function digest(triggers: pulumi.Input<unknown>[]): pulumi.Output<string[]> {
  return pulumi.all(triggers).apply(values => [createHash('sha256').update(JSON.stringify(values)).digest('hex')]);
}

// No ExecStartPre pull: deploys pull explicitly, and a boot should not wait on (or fail with) a registry.
function systemdUnit(name: string, dir: string): string {
  return `[Unit]
Description=${name} (Docker Compose)
After=docker.service network-online.target
Wants=network-online.target
Requires=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=${dir}
ExecStart=/usr/bin/docker compose up -d --remove-orphans
ExecStop=/usr/bin/docker compose stop
TimeoutStartSec=0

[Install]
WantedBy=multi-user.target
`;
}

/**
 * Start the new generation beside the one serving, which hands it its sockets, drains and exits by itself; then clear
 * the old one away. One handoff at a time: a generation still draining refuses a third, so the rollout fails loudly
 * instead. The old generation must exit 0: under a restart policy of `on-failure`, Docker would start one that exited
 * otherwise again, to reclaim its sockets, so that fails loudly too. A generation that did not change starts nothing and
 * waits for nothing, but its definition must not have changed either: `--no-recreate` leaves a running container as it
 * is, so a change made without a new generation (compose's config hash differing) fails loudly, asking for one. A container from before the app
 * rolled out by handoff (no label) cannot hand anything on, so it is stopped first, drained by its stop signal, and the
 * new generation starts cold. The generation serving is listed by its whole ID (`--no-trunc`), as `docker compose ps -q`
 * prints the one wanted: against the short ID `docker ps -q` prints otherwise, an unchanged generation read as another
 * and was waited on to exit.
 */
function handoffRollout(app: string, handoff: HandoffService, checks: readonly HealthCheck[]): string {
  const project = shellQuote(`label=com.docker.compose.project=${app}`);
  const label = shellQuote(`label=${HANDOFF_LABEL}=${handoff.label}`);
  const service = shellQuote(handoff.service);
  const labelled = shellQuote(`{{.ID}} {{.Label "${HANDOFF_LABEL}"}}`);
  const configHash = shellQuote('{{index .Config.Labels "com.docker.compose.config-hash"}}');
  return `legacy=$(docker ps --filter ${project} --format ${labelled} | awk '$2 == "" { print $1 }')
for container in $legacy; do docker stop "$container" >/dev/null; done
old=$(docker ps -q --no-trunc --filter ${project} --filter ${label})
if [ "$(printf '%s' "$old" | grep -c . || true)" -gt 1 ]; then
  echo 'A previous handoff has not finished draining' >&2
  docker ps --filter ${project} --filter ${label}
  exit 1
fi
docker compose up -d --no-recreate
current=$(docker compose ps -q ${service})
${probeLoop(
  `[ -n "$current" ] && [ "$(docker inspect -f '{{.State.Running}}' "$current")" = true ]`,
  `${handoff.service} is not running`
)}
if [ -n "$old" ] && [ "$old" = "$current" ]; then
  running=$(docker inspect -f ${configHash} "$current")
  wanted=$(docker compose config --hash ${service})
  if [ "$running" != "\${wanted##* }" ]; then
    echo ${shellQuote(`${handoff.service} changed but kept its generation, so it was not started again: bump its generation`)} >&2
    exit 1
  fi
fi
started=$(docker inspect -f '{{.State.StartedAt}}' "$current")
${healthGate(checks, `docker compose logs --no-log-prefix --since "$started" ${service} 2>&1`)}
if [ -n "$old" ] && [ "$old" != "$current" ]; then
  for container in $old; do
    if ! code=$(timeout ${HANDOFF_EXIT_SECONDS} docker wait "$container"); then
      echo "The generation handed off ($container) did not exit within ${HANDOFF_EXIT_SECONDS}s" >&2
      docker logs --tail=100 "$container"
      exit 1
    fi
    if [ "$code" != 0 ]; then
      echo "The generation handed off ($container) exited with status $code rather than draining cleanly" >&2
      docker logs --tail=100 "$container"
      exit 1
    fi
  done
fi
docker compose up -d --remove-orphans`;
}

// One script for every file, so a redeploy never observes a partially written app. umask keeps
// secret files private until chmod sets their final mode. A `replace` file is written beside its target and renamed
// over it, so a process watching it never reads half of it.
function fileManifest(files: readonly ManagedFile[], directories: readonly ManagedDirectory[]): pulumi.Output<string> {
  return pulumi.all(files.map(file => file.content)).apply(contents =>
    [
      'set -eu',
      'umask 077',
      ...directories.map(directory => `install -d -m ${directory.mode} ${shellQuote(directory.path)}`),
      ...files.map((file, index) => {
        const written = file.write === 'replace' ? `${file.path}.fleet-new` : file.path;
        return [
          `install -m 0755 -d ${shellQuote(posix.dirname(file.path))}`,
          `base64 -d > ${shellQuote(written)} <<'__FLEET_FILE__'`,
          Buffer.from(contents[index], 'utf8').toString('base64'),
          '__FLEET_FILE__',
          `chmod ${file.mode} ${shellQuote(written)}`,
          ...(written === file.path ? [] : [`mv -f ${shellQuote(written)} ${shellQuote(file.path)}`])
        ].join('\n');
      })
    ].join('\n')
  );
}

/**
 * Takes a terminal's colour and style sequences (ESC `[`, parameters, a letter) out of the lines it reads, so a log
 * check's pattern is matched against the text an app printed: moq-relay colours every line, even into a pipe.
 */
const PLAIN_TEXT = `sed "s/$(printf '\\033')\\[[0-9;]*[A-Za-z]//g"`;

/**
 * Each check in turn, retried for up to `HEALTH_ATTEMPTS` seconds. A log check reads `logs`: the app's own lines, as
 * plain text.
 */
function healthGate(checks: readonly HealthCheck[], logs = 'docker compose logs --no-log-prefix 2>&1'): string {
  return checks
    .map(check => {
      if ('log' in check) {
        return probeLoop(
          `${logs} | ${PLAIN_TEXT} | grep -Eq ${shellQuote(check.log)}`,
          `Health check failed: no log line /${check.log}/`
        );
      }
      const fetch = `curl -fsS --max-time 2 ${shellQuote(check.url)}`;
      const probe = check.expect ? `${fetch} | grep -Eq ${shellQuote(check.expect)}` : `${fetch} >/dev/null`;
      return probeLoop(probe, `Health check failed: ${check.url}`);
    })
    .join('\n');
}

function probeLoop(probe: string, failure: string): string {
  return `attempt=1
until ${probe}; do
  if [ "$attempt" -ge ${HEALTH_ATTEMPTS} ]; then
    echo ${shellQuote(failure)} >&2
    docker compose logs --tail=100
    exit 1
  fi
  attempt=$((attempt + 1))
  sleep 1
done`;
}

function inDir(dir: string, script: string): string {
  return `set -eu\ncd ${shellQuote(dir)}\n${script}`;
}

function asRemoteScript(script: string, sudo: boolean): string {
  return sudo ? `sudo /bin/sh -s <<'__FLEET_SUDO__'\n${script.trim()}\n__FLEET_SUDO__\n` : script;
}

/** Service and volume names must be compose keys and their definitions mappings. */
function assertComposeNames(app: string, kind: string, record: Record<string, ComposeMapping>): void {
  for (const [name, value] of Object.entries(record)) {
    // Values are typed as mappings, but a stack may build them from untyped config; fail here, not on the host.
    if (!COMPOSE_NAME.test(name)) throw new Error(`Compose app "${app}" ${kind} name "${name}" is invalid.`);
    // eslint-disable-next-line anti-slop/no-runtime-typeof -- guards untyped callers; the contract says mapping.
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Compose app "${app}" ${kind} "${name}" must be a mapping.`);
    }
  }
}

function assertHealthUrls(app: ComposeApp): void {
  for (const check of app.health ?? []) if ('url' in check) assertHealthUrl(app.name, check.url);
}

function assertHealthUrl(app: string, url: string): void {
  const protocol = URL.parse(url)?.protocol;
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(`Compose app "${app}" health check URL must be an absolute HTTP(S) URL, got "${url}".`);
  }
}

/** Whether a compose value is a plain mapping, known at plan time. */
function isMapping(value: ComposeValue | undefined): value is ComposeMapping {
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- compose values may be Outputs, which plan-time checks skip.
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return false;
  return !pulumi.Output.isInstance(value) && !(value instanceof Promise);
}

/** The value when it is a plain string; Pulumi inputs are unknown at plan time and yield undefined. */
function plainString(value: ComposeValue | undefined): string | undefined {
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- compose values may be Outputs, which plan-time checks skip.
  return typeof value === 'string' ? value : undefined;
}
