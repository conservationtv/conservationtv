import { execFileSync } from 'node:child_process';
import { relative } from 'node:path';
import type { Context } from '@oxlint/plugins';

import type { Comment } from './classify.ts';
import { settingsOf } from './settings.ts';

type ChangedLines = Set<number> | 'whole-file';

type Changes = { root: string; files: Map<string, ChangedLines> };

const changesByBase = new Map<string, Changes | null>();

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 256 * 1024 * 1024
  });
}

function mergeBase(cwd: string, base: string): string {
  for (const candidate of [`origin/${base}`, base]) {
    try {
      return git(cwd, ['merge-base', 'HEAD', candidate]).trim();
    } catch {
      continue;
    }
  }
  return 'HEAD';
}

function parseDiff(diff: string, files: Map<string, ChangedLines>): void {
  let lines: Set<number> | null = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const path = line.slice(4);
      lines = path.startsWith('b/') ? new Set() : null;
      if (lines !== null) files.set(path.slice(2), lines);
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (hunk === null || lines === null) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let offset = 0; offset < count; offset++) lines.add(start + offset);
  }
}

function loadChanges(cwd: string, base: string): Changes | null {
  try {
    const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
    const files = new Map<string, ChangedLines>();
    parseDiff(git(root, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', mergeBase(root, base)]), files);
    for (const path of git(root, ['ls-files', '--others', '--exclude-standard']).split('\n')) {
      if (path !== '') files.set(path, 'whole-file');
    }
    return { root, files };
  } catch {
    return null;
  }
}

function changesFor(cwd: string, base: string): Changes | null {
  const key = `${cwd}\0${base}`;
  if (!changesByBase.has(key)) changesByBase.set(key, loadChanges(cwd, base));
  return changesByBase.get(key) ?? null;
}

/**
 * Whether any line of these comments is in scope: every line when the scope is `all`, or outside a git checkout;
 * otherwise a line added or changed since the merge base with the base branch, or any line of an untracked file.
 */
export function inScope(context: Context, comments: readonly Comment[]): boolean {
  const settings = settingsOf(context);
  if (settings.scope === 'all') return true;
  const changes = changesFor(context.cwd, settings.base);
  if (changes === null) return true;
  const changed = changes.files.get(relative(changes.root, context.physicalFilename));
  if (changed === undefined) return false;
  if (changed === 'whole-file') return true;
  return comments.some(comment => {
    const { start, end } = context.sourceCode.getLoc(comment);
    for (let line = start.line; line <= end.line; line++) if (changed.has(line)) return true;
    return false;
  });
}
