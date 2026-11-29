import type { GuideFile, GuideNotes, GuidePage, GuideReport, Note, Stage } from '@conservationtv/runner/guide';
import { createContext, use } from 'react';
import type { Review, ReviewFile, Thread } from '../../shared/review.ts';
import type { Drafts } from '../drafts.ts';
import type { ViewedFiles } from '../viewed.ts';

// What every part of a guide page reads: the pull request, the guide, the page being read, and the reviewer's own
// state (what they have viewed, the comments they are writing). Provided once by the page, so the parts take only what
// they draw.

export interface GuideReading {
  review: Review;
  guide: GuideReport;
  page: GuidePage;
  /** An agent's notes on the guide, when one wrote any and the reviewer has them shown. */
  notes: GuideNotes | null;
  viewed: ViewedFiles;
  drafts: Drafts;
  /** Long lines wrapped rather than scrolled sideways. */
  wrap: boolean;
  /** The pull request's changed files as GitHub has them, by path: their hunks, and what a comment needs. */
  files: ReadonlyMap<string, ReviewFile>;
}

export const GuideContext = createContext<GuideReading | null>(null);

export function useGuide(): GuideReading {
  const reading = use(GuideContext);
  if (!reading) throw new Error('A guide part was drawn outside a guide page.');
  return reading;
}

/** A name as part of an element id: letters, digits and dashes. */
function slug(text: string): string {
  return text.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** The element ids the page's parts are linked to by. */
export const anchors = {
  stage: (id: string) => `stage-${slug(id)}`,
  file: (path: string) => `file-${slug(path)}`,
  operation: (key: string) => `operation-${slug(key)}`,
  route: (id: string) => `route-${slug(id)}`,
  migration: (name: string) => `migration-${slug(name)}`,
  export: (name: string) => `export-${slug(name)}`
};

/** Brings a part of the page to the top of what is being read, and leaves its id in the address to link to. */
export function jump(id: string): void {
  const target = document.getElementById(id);
  if (!target) return;
  target.scrollIntoView({ block: 'start' });
  window.history.replaceState(null, '', `#${id}`);
}

/** Where a page of a pull request's guide is, optionally at one of its parts. */
export function pageHref(number: number, page: string, anchor?: string): string {
  return `/pr/${number}/guide/${page}${anchor ? `#${anchor}` : ''}`;
}

/** Every file a stage shows: its own, and what was generated from it. */
export function stageFiles(stage: Stage): GuideFile[] {
  return stage.kind === 'operations' ? [...stage.files, ...stage.generated] : stage.files;
}

/** Every file a page shows. */
export function pageFiles(page: GuidePage): GuideFile[] {
  return page.stages.flatMap(stageFiles);
}

/** The files of a list that are read rather than checked: not generated output, lockfiles or snapshots. */
export function readFiles(files: readonly GuideFile[]): GuideFile[] {
  return files.filter(file => !file.folded);
}

function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : many}`;
}

/** How many of each kind of change a list holds, said in order: `7 new, 7 changed, 2 retired`. */
function changesOf(changes: readonly string[], removed: string): string {
  const counts = [
    [changes.filter(change => change === 'added').length, 'new'],
    [changes.filter(change => change === 'changed').length, 'changed'],
    [changes.filter(change => change === 'removed').length, removed]
  ] as const;
  return counts
    .filter(([count]) => count > 0)
    .map(([count, word]) => `${count} ${word}`)
    .join(', ');
}

/** A stage in a line: how much of what it holds. */
export function stageSummary(stage: Stage): string {
  if (stage.kind === 'operations') {
    return changesOf(
      stage.operations.map(operation => operation.change),
      'retired'
    );
  }
  if (stage.kind === 'routes') return plural(stage.routes.length, 'route');
  if (stage.kind === 'database') return plural(stage.migrations.length, 'migration');
  if (stage.kind === 'screens') return plural(stage.screens.length, 'screen');
  if (stage.kind === 'exports') return plural(stage.exports.length, 'export');
  if (stage.kind === 'packages') {
    const moved = stage.dependencies.length + stage.environment.length + stage.scripts.length;
    return moved ? plural(moved, 'change') : '';
  }
  return plural(stage.files.length, 'file');
}

/** Whether a stage has nothing to read at all: it is kept so the page can say so. */
export function isEmpty(stage: Stage): boolean {
  return !stageFiles(stage).length && !stageSummary(stage);
}

/** The threads still open on a set of files. */
export function openThreads(review: Review, files: readonly GuideFile[]): Thread[] {
  const paths = new Set(files.map(file => file.path));
  return review.threads.filter(thread => thread.resolved !== true && paths.has(thread.path));
}

/** An agent's note on one thing of the page being read, by what it is of. */
export function noteOn(reading: GuideReading, item: string): Note | null {
  return reading.notes?.pages[reading.page.id]?.items[item] ?? null;
}

/** A project's name without the scope every project of the workspace shares. */
export function shortName(page: GuidePage): string {
  return page.name.replace(/^@[^/]+\//, '');
}

/** How many of a list of files the reviewer has marked viewed, of those there are to read. */
export function useProgress(files: readonly GuideFile[]): [viewed: number, total: number] {
  const reading = useGuide();
  const read = readFiles(files);
  const viewed = read.filter(file => {
    const source = reading.files.get(file.path);
    return source ? reading.viewed.isViewed(source) : false;
  });
  return [viewed.length, read.length];
}
