import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync
} from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { ScenarioReportSchema, SCENARIOS_FILE, type ScenarioReport } from './scenarios.ts';
import { git } from './workspace.ts';

export const WEB = 'apps/studio/web';
export const SCENARIOS = 'apps/studio/scenarios';
export const BUILDS = path.join(homedir(), '.cache', 'conservationtv', 'studio-web');
const BASE_SHOTS = path.join(homedir(), '.cache', 'conservationtv', 'studio-scenarios');
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const CAPTURED_WITH = [
  'apps/studio/scenarios',
  'apps/studio/api/contracts',
  'apps/studio/api/src/health',
  'apps/studio/sdk',
  'apps/agent/sdk',
  'packages/versioned-api',
  'packages/reports',
  'packages/shows',
  'packages/cameras',
  'pnpm-lock.yaml'
];
const CONCURRENCY = Math.min(12, Math.max(4, availableParallelism() - 2));
/** Runs a command to completion, its output shown as it goes; fails with the command when it does. */
export function run(command: string, args: readonly string[], cwd: string): void {
  const result = spawnSync(command, args, {
    cwd,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1', CI: '1' }
  });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed in ${cwd}`);
}

export function installedWorktree(root: string, commit: string, filters: readonly string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'scenarios-'));
  git(root, ['worktree', 'add', '--detach', '--quiet', dir, commit]);
  const filterArgs = filters.flatMap(filter => ['--filter', filter]);
  run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline', ...filterArgs], dir);
  return dir;
}

export function removeWorktree(root: string, dir: string): void {
  spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: root });
}

/** Builds the web app's client bundle in a checkout, and keeps it under the commit's cache entry. */
export function buildWeb(checkout: string, commit: string): string {
  run(path.join(checkout, WEB, 'node_modules', '.bin', 'react-router'), ['build'], path.join(checkout, WEB));
  const cached = path.join(BUILDS, commit);
  mkdirSync(BUILDS, { recursive: true });
  rmSync(cached, { recursive: true, force: true });
  cpSync(path.join(checkout, WEB, 'build', 'client'), cached, { recursive: true });
  return cached;
}

function baseBuild(root: string, base: string): string | null {
  const cached = path.join(BUILDS, base);
  if (existsSync(path.join(cached, 'index.html'))) {
    const now = new Date();
    utimesSync(cached, now, now);
    return cached;
  }
  const dir = installedWorktree(root, base, ['@conservationtv/web...']);
  try {
    return buildWeb(dir, base);
  } catch (error) {
    console.error(`The merge base's web app didn't build, so the shots won't be compared: ${String(error)}`);
    return null;
  } finally {
    removeWorktree(root, dir);
  }
}

interface Side {
  web: string;
  commit: string;
  label: string;
  fingerprint: string;
  reuse: string[];
}

function capture(head: string, side: Side, out: string, baseline: string | null): void {
  const args = [
    'src/cli.ts',
    'report',
    '--web',
    side.web,
    '--commit',
    side.commit,
    '--label',
    side.label,
    '--out',
    out
  ];
  args.push('--concurrency', String(CONCURRENCY), '--captured-with', side.fingerprint);
  for (const source of side.reuse) args.push('--reuse', source);
  if (baseline) args.push('--baseline', baseline);
  args.push(...(process.env.SCENARIOS_ARGS?.split(/\s+/).filter(Boolean) ?? []));
  const scenarios = path.join(head, SCENARIOS);
  run(path.join(scenarios, 'node_modules', '.bin', 'tsx'), args, scenarios);
}

function prune(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const entry = path.join(dir, name);
    if (Date.now() - statSync(entry).mtimeMs > KEEP_MS) rmSync(entry, { recursive: true, force: true });
  }
}

function capturedWith(root: string, sha: string): string {
  const objects = CAPTURED_WITH.map(entry =>
    spawnSync('git', ['rev-parse', `${sha}:${entry}`], { cwd: root, encoding: 'utf8' }).stdout.trim()
  );
  return createHash('sha256')
    .update([...objects, process.env.SCENARIOS_ARGS ?? ''].join('\n'))
    .digest('hex')
    .slice(0, 16);
}

function baseShots(head: string, base: string, baseWeb: string, fingerprint: string, reviewUrl: string): string | null {
  const cached = path.join(BASE_SHOTS, `${base}-${fingerprint}`);
  if (existsSync(path.join(cached, SCENARIOS_FILE))) {
    console.log(`Reusing the merge base's screenshots from ${cached}.`);
    const now = new Date();
    utimesSync(cached, now, now);
    return cached;
  }
  mkdirSync(BASE_SHOTS, { recursive: true });
  const taking = `${cached}.taking`;
  rmSync(taking, { recursive: true, force: true });
  try {
    const reuse = uploadsOf(head, base, reviewUrl);
    capture(head, { web: baseWeb, commit: base, label: 'base', fingerprint, reuse }, taking, null);
    renameSync(taking, cached);
    return cached;
  } catch (error) {
    console.error(`The merge base's shots failed, so the head's won't be compared: ${String(error)}`);
    rmSync(taking, { recursive: true, force: true });
    return null;
  }
}

export function filesUnder(dir: string, prefix = ''): string[] {
  return readdirSync(dir).flatMap(name => {
    const relative = prefix ? `${prefix}/${name}` : name;
    return statSync(path.join(dir, name)).isDirectory() ? filesUnder(path.join(dir, name), relative) : [relative];
  });
}

export interface ScenariosMade {
  log: string;
  dir: string;
  report: ScenarioReport;
}

function summaryOf(report: ScenarioReport, compared: boolean): string {
  const changed = report.shots.filter(shot => (shot.difference?.ratio ?? 0) > 0).length;
  const issues = report.shots.filter(shot => shot.issues.length > 0).length;
  const comparison = compared ? `${changed} changed from the merge base` : 'not compared: the merge base did not build';
  return `${report.shots.length} shots of ${report.scenarios.length} scenarios, ${comparison}, ${issues} with issues.\n`;
}

function uploadedAt(reviewUrl: string, commit: string): string {
  return `${reviewUrl}/api/results/${commit}/scenarios`;
}

function uploadsOf(head: string, commit: string, reviewUrl: string): string[] {
  const pulls = spawnSync('gh', ['api', `repos/{owner}/{repo}/commits/${commit}/pulls`, '--jq', '.[].head.sha'], {
    cwd: head,
    encoding: 'utf8'
  });
  const heads = pulls.status === 0 ? pulls.stdout.split('\n').filter(Boolean) : [];
  return [commit, ...heads].map(each => uploadedAt(reviewUrl, each));
}

/** The scenarios report of `sha` against `base`, in a directory of its own; the caller removes it after uploading. */
export function scenariosReport(root: string, sha: string, base: string, reviewUrl: string): ScenariosMade {
  const out = mkdtempSync(path.join(tmpdir(), 'scenarios-report-'));
  const head = installedWorktree(root, sha, ['@conservationtv/web...', '@conservationtv/studio-scenarios...']);
  try {
    // The shell Playwright drives: installed once per machine, skipped when it already is.
    run(
      path.join(head, SCENARIOS, 'node_modules', '.bin', 'playwright'),
      ['install', '--only-shell', 'chromium'],
      head
    );
    prune(BUILDS);
    prune(BASE_SHOTS);
    const headWeb = buildWeb(head, sha);
    const baseWeb = baseBuild(root, base);
    const fingerprint = capturedWith(root, sha);
    const baseline = baseWeb ? baseShots(head, base, baseWeb, fingerprint, reviewUrl) : null;
    const reuse = [...(baseline ? [baseline] : []), uploadedAt(reviewUrl, sha)];
    capture(head, { web: headWeb, commit: sha, label: 'head', fingerprint, reuse }, path.join(out, 'report'), baseline);
    const dir = path.join(out, 'report');
    const report = ScenarioReportSchema.parse(JSON.parse(readFileSync(path.join(dir, SCENARIOS_FILE), 'utf8')));
    return { log: summaryOf(report, baseline !== null), dir, report };
  } finally {
    removeWorktree(root, head);
  }
}
