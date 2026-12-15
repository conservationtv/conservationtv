import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { contractsOf, ReleaseDocumentSchema, type ReleaseDocument } from './compare.js';
import type { ContractsProject } from './config.js';
import { snapshotNames } from './snapshot-status.js';

/** The project parts the release checks read. */
export type ReleaseProject = Pick<ContractsProject, 'document' | 'snapshots' | 'root' | 'paths' | 'moved'>;

export interface Release {
  name: string;
  document: ReleaseDocument;
}
interface ReleasedContract {
  contract: string;
  release: string;
}

/**
 * Changes to frozen contracts accepted once, by hand, in `contracts/accepted-drift.json` beside the snapshots. Each is
 * pinned to the release that froze the operation and to the exact contract it changed into, so it is not a rule: any
 * further change to that operation fails as before.
 */
const AcceptedDriftSchema = z.object({
  accepted: z.array(
    z.object({
      operation: z.string(),
      frozenBy: z.string(),
      /** The SHA-256 of the canonical contract the operation changed into (`contractHash`). */
      contract: z.string(),
      reason: z.string()
    })
  )
});
type AcceptedDrift = z.output<typeof AcceptedDriftSchema>;

/** Whether `operation`, frozen by `release`, may now have `contract`. */
export type AcceptsDrift = (operation: string, release: string, contract: string) => boolean;

const acceptsNone: AcceptsDrift = () => false;

/** The hash an accepted drift pins a canonical contract by. */
export function contractHash(contract: string): string {
  const hash = createHash('sha256');
  hash.update(contract);
  return hash.digest('hex');
}

/** The drift accepted for this project, or none. */
export function readAcceptedDrift(project: Pick<ReleaseProject, 'snapshots'>): AcceptsDrift {
  const file = join(dirname(project.snapshots), 'accepted-drift.json');
  if (!existsSync(file)) return acceptsNone;
  const text = readFileSync(file, 'utf8');
  const { accepted }: AcceptedDrift = AcceptedDriftSchema.parse(JSON.parse(text));
  return (operation, release, contract) => {
    const hash = contractHash(contract);
    return accepted.some(
      entry => entry.operation === operation && entry.frozenBy === release && entry.contract === hash
    );
  };
}

/** Validate release history, allowing retirement but never reuse with a different contract unless accepted. */
export function checkContractHistory(releases: Iterable<Release>, accepts: AcceptsDrift = acceptsNone): void {
  const released = new Map<string, ReleasedContract>();
  for (const { name, document } of releases) {
    // Against each operation's contract as last released, oldest release first: a later release, or the current
    // bundle, may only repeat it, retire it, or change it to exactly a contract accepted from that release.
    for (const [id, contract] of contractsOf(document)) {
      const previous = released.get(id);
      if (previous && previous.contract !== contract && !accepts(id, previous.release, contract)) {
        throw new Error(
          `${id} is frozen by ${previous.release} and differs in ${name}. Register a new operation version.`
        );
      }
      released.set(id, { contract, release: name });
    }
  }
}

/** Read the current bundle as released JSON. */
export function readCurrent(project: ReleaseProject): ReleaseDocument {
  return ReleaseDocumentSchema.parse(JSON.parse(readFileSync(project.document, 'utf8')));
}

/** Read the immutable release history, oldest first, in a reusable form for gates and advisory checks. */
export function readReleases(project: ReleaseProject): Release[] {
  return snapshotNames(project).map(name => ({ name, document: readSnapshot(project, name) }));
}

export function readSnapshot(project: Pick<ReleaseProject, 'snapshots'>, name: string): ReleaseDocument {
  return ReleaseDocumentSchema.parse(JSON.parse(readFileSync(join(project.snapshots, `${name}.json`), 'utf8')));
}

/** Compare all releases, including versions removed from the current server and later reintroduced. */
export function checkReleasedContracts(project: ReleaseProject, current: ReleaseDocument): void {
  const accepts = readAcceptedDrift(project);
  checkContractHistory([...readReleases(project), { name: 'current', document: current }], accepts);
}

/** Bundles outgrow `execFileSync`'s 1 MiB default (the studio API's is over a megabyte), so Git may print this much. */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

/** Existing snapshots cannot be changed or deleted; new snapshots are permitted. */
export function checkSnapshotFiles(project: ReleaseProject, base = 'HEAD'): void {
  // A freshly initialized starter has no frozen Git history until its first commit.
  const { root } = project;
  if (base === 'HEAD' && spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root }).status !== 0)
    return;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, maxBuffer: GIT_MAX_BUFFER });
  const frozen = (snapshots: string) =>
    git('ls-tree', '-r', '--name-only', '-z', base, '--', snapshots).toString().split('\0').filter(Boolean);
  // Each snapshot frozen at the base, where it is now: one frozen before the snapshots moved is now in their new place.
  const places = [
    ...frozen(project.paths.snapshots).map(path => [path, path] as const),
    ...(project.moved
      ? frozen(project.moved.snapshots).map(
          path => [path, project.paths.snapshots + path.slice(project.moved!.snapshots.length)] as const
        )
      : [])
  ];
  for (const [path, now] of places) {
    const file = join(root, now);
    if (!existsSync(file) || !readFileSync(file).equals(git('show', `${base}:${path}`))) {
      throw new Error(`Released snapshot is immutable: ${path} (compared with ${base})`);
    }
  }
}

/** Whether `path` is in the tree at `base`. */
function existsAt(project: ReleaseProject, base: string, path: string): boolean {
  return spawnSync('git', ['cat-file', '-e', `${base}:${path}`], { cwd: project.root }).status === 0;
}

/** The bundle as committed at `base`, for PR compatibility warnings: where it was then, if it has moved since. */
export function readBundleAt(project: ReleaseProject, base: string): ReleaseDocument {
  const moved = project.moved && !existsAt(project, base, project.paths.document) ? project.moved : undefined;
  const document = (moved ?? project.paths).document;
  return ReleaseDocumentSchema.parse(
    JSON.parse(
      execFileSync('git', ['show', `${base}:${document}`], {
        cwd: project.root,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER
      })
    )
  );
}
