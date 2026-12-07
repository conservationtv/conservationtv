import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';

import type { ReportData, ReportShot } from './report.ts';
import { readReport } from './reports.ts';

/** A build's files by their path in it, each with its MD5. */
export type BuildFiles = Record<string, string>;

/**
 * React Router's manifest: renamed by every build in which any route's code changed, and named by both HTML pages. A
 * page's own routes' code is among the files it loaded, so the manifest counts only for its routes (which there
 * are, and where), under one name; the HTML pages count without its name.
 */
const MANIFEST = /assets\/manifest-[\w-]+\.js/gu;
const MANIFEST_FILE = 'assets/manifest.js';

function md5(content: string | Buffer): string {
  return createHash('md5').update(content).digest('hex');
}

/** A route as the manifest lists it, without the files its code is in (which zod leaves out). */
const ManifestRouteSchema = z.object({
  id: z.string(),
  parentId: z.string().optional(),
  path: z.string().optional(),
  index: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
  hasAction: z.boolean().optional(),
  hasLoader: z.boolean().optional(),
  hasClientAction: z.boolean().optional(),
  hasClientLoader: z.boolean().optional(),
  hasClientMiddleware: z.boolean().optional(),
  hasDefaultExport: z.boolean().optional(),
  hasErrorBoundary: z.boolean().optional()
});
type ManifestRoute = z.output<typeof ManifestRouteSchema>;
const ManifestSchema = z.object({ routes: z.record(z.string(), ManifestRouteSchema) });
type Manifest = z.output<typeof ManifestSchema>;

function manifestRoutes(script: string): string {
  const manifest: Manifest = ManifestSchema.parse(
    JSON.parse(script.slice(script.indexOf('=') + 1).replace(/;\s*$/u, ''))
  );
  const routes: Record<string, ManifestRoute> = manifest.routes;
  return JSON.stringify(routes);
}

function contentOf(file: string, bytes: Buffer): [string, string] {
  if (/^assets\/manifest-[\w-]+\.js$/u.test(file)) return [MANIFEST_FILE, md5(manifestRoutes(bytes.toString('utf8')))];
  if (file.endsWith('.html')) return [file, md5(bytes.toString('utf8').replace(MANIFEST, MANIFEST_FILE))];
  return [file, md5(bytes)];
}

/** Every file of a built web app, by its path relative to the build, with its MD5 as it counts (contentOf). */
export function buildFilesOf(web: string): BuildFiles {
  const entries: [string, string][] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else entries.push(contentOf(relative(web, path), readFileSync(path)));
    }
  };
  walk(web);
  return Object.fromEntries(entries);
}

const FROM_THE_MOCK = new Set(['/config.js']);

function servedContent(build: BuildFiles, path: string): string | null {
  if (FROM_THE_MOCK.has(path)) return null;
  const file = (path.endsWith('/') ? `${path}index.html` : path).slice(1).replace(MANIFEST, MANIFEST_FILE);
  return build[file] ?? build['__spa-fallback.html'] ?? 'missing';
}

/**
 * An earlier report shots can be taken from: a directory, or the address of one the review tool serves (a run's files,
 * `…/api/results/<commit>/scenarios`), whose files are fetched as they're taken. `at` is where it is, either way.
 */
export interface ReuseSource {
  at: string;
  data: ReportData;
}

function isRemote(at: string): boolean {
  return /^https?:\/\//u.test(at);
}

/** An earlier report to reuse, or null (said why) when there is none there: a remote one not uploaded, say. */
export async function reuseSourceOf(at: string): Promise<ReuseSource | null> {
  if (!isRemote(at)) return existsSync(join(at, 'report.json')) ? { at, data: readReport(at) } : null;
  const response = await fetch(`${at}/report.json`).catch(() => null);
  if (!response?.ok) {
    console.log(`No report to reuse at ${at}${response ? ` (${response.status})` : ''}.`);
    return null;
  }
  const data: ReportData = await response.json();
  return { at, data };
}

export interface Reused {
  source: ReuseSource;
  shot: ReportShot;
}

export class Reuse {
  private readonly shots = new Map<string, Reused>();

  constructor(sources: ReuseSource[], capturedWith: string | null, build: BuildFiles) {
    if (!capturedWith) return;
    for (const source of sources) this.add(source, capturedWith, build);
  }

  private add(source: ReuseSource, capturedWith: string, build: BuildFiles) {
    const { build: theirs, capturedWith: theirFingerprint } = source.data;
    if (!theirs || theirFingerprint !== capturedWith) return;
    for (const shot of source.data.shots) {
      if (!this.shots.has(shot.key) && sameCode(shot, theirs, build)) this.shots.set(shot.key, { source, shot });
    }
  }

  get(key: string): Reused | undefined {
    return this.shots.get(key);
  }

  get size(): number {
    return this.shots.size;
  }
}

function sameCode(shot: ReportShot, theirs: BuildFiles, ours: BuildFiles): boolean {
  if (!shot.loaded?.length) return false;
  return shot.loaded.every(path => servedContent(theirs, path) === servedContent(ours, path));
}

async function fetchFile(at: string, file: string, to: string): Promise<boolean> {
  mkdirSync(dirname(to), { recursive: true });
  if (!isRemote(at)) {
    if (!existsSync(join(at, file))) return false;
    copyFileSync(join(at, file), to);
    return true;
  }
  const response = await fetchAgain(`${at}/${file}`);
  if (!response?.ok) return false;
  writeFileSync(to, Buffer.from(await response.arrayBuffer()));
  return true;
}

const FETCH_TRIES = 3;

async function fetchAgain(url: string): Promise<Response | null> {
  for (let attempt = 1; attempt <= FETCH_TRIES; attempt++) {
    // A 404 is an answer: the file isn't there. Anything else that failed may go through next time.
    const response = await fetch(url).catch(() => null);
    if (response && (response.ok || response.status < 500)) return response;
    await new Promise(done => setTimeout(done, 200 * attempt));
  }
  return null;
}

/**
 * A reused shot's files put into this report at the same paths. False when its image can't be had (a remote file gone
 * missing), so the shot is captured after all; a missing thumbnail or snapshot only goes without.
 */
export async function copyReused({ source, shot }: Reused, outDir: string): Promise<boolean> {
  const [image] = await Promise.all(
    [shot.file, shot.thumb, shot.aria].map(file => (file ? fetchFile(source.at, file, join(outDir, file)) : false))
  );
  return image === true;
}
