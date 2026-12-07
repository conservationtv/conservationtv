import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Lines } from '../calls.ts';
import { classify, type Category } from '../classify.ts';
import { git } from '../workspace.ts';

export interface ChangedFile {
  path: string;
  previousPath: string | null;
  status: 'added' | 'removed' | 'modified' | 'renamed';
  additions: number;
  deletions: number;
  category: Category;
  generator: string | null;
}

export interface Checkout {
  root: string;
  base: string;
  files: readonly string[];
  changed: readonly ChangedFile[];
  /** A file at the head, or null when it has none by that path. */
  head(file: string): string | null;
  /** A file at the merge base, or null. */
  before(file: string): string | null;
  /** The lines of a file the pull request added or changed, at the head. */
  changedLines(file: string): readonly Lines[];
  patch(file: string): string | null;
}

const statuses = new Map<string, ChangedFile['status']>([
  ['A', 'added'],
  ['D', 'removed'],
  ['M', 'modified'],
  ['R', 'renamed']
]);

/** One entry of `git diff --name-status -z`: a status, then one path, or two for a rename. */
interface StatusEntry {
  status: ChangedFile['status'];
  path: string;
  previousPath: string | null;
}

/** The entries of `git diff --name-status -z`, in order. */
function statusEntries(output: string): StatusEntry[] {
  const fields = output.split('\0').filter(Boolean);
  const entries: StatusEntry[] = [];
  let index = 0;
  while (index < fields.length) {
    // A rename's status is followed by where the file was, then where it is.
    const status = statuses.get(fields[index]?.charAt(0) ?? '') ?? 'modified';
    const renamed = status === 'renamed';
    const first = fields[index + 1] ?? '';
    const second = fields[index + 2] ?? '';
    entries.push({ status, path: renamed ? second : first, previousPath: renamed ? first : null });
    index += renamed ? 3 : 2;
  }
  return entries;
}

/** Lines added and deleted by file, from `git diff --numstat`, which names a renamed file by where it is now. */
function lineCounts(root: string, base: string): Map<string, [number, number]> {
  const counts = new Map<string, [number, number]>();
  for (const line of git(root, ['diff', '--numstat', '--no-renames', base, 'HEAD']).split('\n')) {
    const [added = '0', deleted = '0', file] = line.split('\t');
    if (file) counts.set(file, [Number(added) || 0, Number(deleted) || 0]);
  }
  return counts;
}

function headLines(header: string): Lines | null {
  const match = header.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
  if (!match) return null;
  const count = Number(match[2] ?? 1);
  return count > 0 ? { start: Number(match[1]), end: Number(match[1]) + count - 1 } : null;
}

function changedLinesByFile(root: string, base: string): Map<string, Lines[]> {
  const byFile = new Map<string, Lines[]>();
  let current: Lines[] | null = null;
  for (const line of git(root, ['diff', '-U0', '--no-color', '--no-renames', base, 'HEAD']).split('\n')) {
    const file = line.match(/^\+\+\+ b\/(.+)$/);
    if (file?.[1]) {
      current = [];
      byFile.set(file[1], current);
      continue;
    }
    const lines = line.startsWith('@@') ? headLines(line) : null;
    if (lines) current?.push(lines);
  }
  return byFile;
}

function firstLine(root: string, file: string): string | null {
  const absolute = path.join(root, file);
  if (!existsSync(absolute)) return null;
  return readFileSync(absolute, 'utf8').split('\n', 1)[0] ?? null;
}

function show(root: string, commit: string, file: string): string | null {
  const result = spawnSync('git', ['show', `${commit}:${file}`], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024
  });
  return result.status === 0 ? result.stdout : null;
}

export function openCheckout(root: string, base: string): Checkout {
  const counts = lineCounts(root, base);
  const lines = changedLinesByFile(root, base);
  const entries = statusEntries(git(root, ['diff', '--name-status', '-M', '-z', base, 'HEAD']));
  const changed = entries.map((entry): ChangedFile => {
    const [additions, deletions] = counts.get(entry.path) ?? [0, 0];
    const header = entry.status === 'added' ? firstLine(root, entry.path) : null;
    return { ...entry, additions, deletions, ...classify(entry.path, header) };
  });
  const before = new Map<string, string | null>();
  const head = new Map<string, string | null>();
  return {
    root,
    base,
    files: git(root, ['ls-files']).split('\n').filter(Boolean),
    changed,
    head(file) {
      if (!head.has(file)) {
        const absolute = path.join(root, file);
        head.set(file, existsSync(absolute) ? readFileSync(absolute, 'utf8') : null);
      }
      return head.get(file) ?? null;
    },
    before(file) {
      if (!before.has(file)) before.set(file, show(root, base, file));
      return before.get(file) ?? null;
    },
    changedLines(file) {
      return lines.get(file) ?? [];
    },
    patch(file) {
      const diff = git(root, ['diff', '--no-color', '--no-renames', base, 'HEAD', '--', file]);
      const at = diff.indexOf('\n@@ ');
      return at < 0 ? null : diff.slice(at + 1).replace(/\n$/, '');
    }
  };
}

/** Whether any of `ranges` touches `lines`. */
export function touches(ranges: readonly Lines[], lines: Lines): boolean {
  return ranges.some(range => range.start <= lines.end && lines.start <= range.end);
}

/** Whether `ranges` cover every one of `lines`. */
export function covers(ranges: readonly Lines[], lines: Lines): boolean {
  return ranges.some(range => range.start <= lines.start && range.end >= lines.end);
}
