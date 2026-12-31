// Building a Rust service, and knowing when to: Cargo says which of the workspace's crates it is made of, which are
// watched, and whether a build changed its executable.

import { copyFileSync, constants, mkdirSync, rmSync, watch } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { run, type Command, type Running } from './processes.ts';

const MetadataSchema = z.object({
  packages: z.array(
    z.object({ id: z.string(), name: z.string(), manifest_path: z.string(), source: z.string().nullable() })
  ),
  resolve: z.object({ nodes: z.array(z.object({ id: z.string(), dependencies: z.array(z.string()) })) }),
  workspace_root: z.string()
});
type Metadata = z.output<typeof MetadataSchema>;

const ArtifactSchema = z.object({
  reason: z.literal('compiler-artifact'),
  executable: z.string(),
  fresh: z.boolean(),
  target: z.object({ name: z.string() })
});
type Artifact = z.output<typeof ArtifactSchema>;

/** What a build made: the executable, and whether it was already up to date. */
export type Built = Pick<Artifact, 'executable' | 'fresh'>;

const cargo = (cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]): Command => ({
  command: 'cargo',
  args,
  cwd,
  env
});

/** The directories of the crates `name` is built from that are in this repository, its own included. */
export function localCrates(metadata: Metadata, name: string): string[] {
  const packages = new Map(metadata.packages.map(crate => [crate.id, crate]));
  const dependencies = new Map(metadata.resolve.nodes.map(node => [node.id, node.dependencies]));
  const start = metadata.packages.find(crate => crate.name === name && crate.source === null);
  if (start === undefined) throw new Error(`The Cargo workspace has no ${name}`);
  const seen = new Set([start.id]);
  for (const id of seen) for (const dependency of dependencies.get(id) ?? []) seen.add(dependency);
  return [...seen]
    .map(id => packages.get(id))
    .filter(crate => crate !== undefined && crate.source === null)
    .map(crate => path.dirname(crate?.manifest_path ?? ''));
}

export async function readMetadata(root: string, env: NodeJS.ProcessEnv, log: (text: string) => void) {
  const lines: string[] = [];
  const command = cargo(root, env, ['metadata', '--locked', '--format-version', '1']);
  const code = await run(command, log, text => lines.push(text)).exited;
  if (code !== 0) throw new Error('cargo metadata failed');
  return MetadataSchema.parse(JSON.parse(lines.join('\n')));
}

/** The executable a line of Cargo's JSON messages says it made for `name`. */
export function artifact(line: string, name: string): Built | null {
  if (!line.startsWith('{')) return null;
  const parsed = ArtifactSchema.safeParse(JSON.parse(line));
  return parsed.success && parsed.data.target.name === name ? parsed.data : null;
}

export interface Build {
  running: Running;
  /** What it made, or null when it failed. */
  built: Promise<Built | null>;
}

/** Builds the binary crate `name`. */
export function build(root: string, env: NodeJS.ProcessEnv, name: string, log: (text: string) => void): Build {
  let made: Built | null = null;
  const args = ['build', '--locked', '-p', name, '--message-format', 'json-render-diagnostics'];
  const running = run(cargo(root, env, args), log, text => {
    made = artifact(text, name) ?? made;
  });
  return { running, built: running.exited.then(code => (code === 0 ? made : null)) };
}

/**
 * A copy of `executable` to run, so that Cargo can write the next one while it does: the agent starts its own
 * executable again for MediaMTX's hooks, which must still be there. Shares its blocks where the file system can.
 */
export function copyToRun(executable: string): string {
  const directory = path.join(path.dirname(executable), 'dev-stack');
  const copy = path.join(directory, path.basename(executable));
  mkdirSync(directory, { recursive: true });
  // Removed first: writing over an executable that still runs is refused, and macOS keeps its old signature.
  rmSync(copy, { force: true });
  copyFileSync(executable, copy, constants.COPYFILE_FICLONE);
  return copy;
}

const SOURCE = /\.(rs|toml|lock|json|html|sql)$/;
const IGNORED = /(^|[\\/])(target|node_modules|dist)[\\/]/;

/** Whether a changed file, relative to its crate, could change the build. */
export const isSource = (file: string) => SOURCE.test(file) && !IGNORED.test(file);

/** Calls `changed` once the sources in `directories` have been still for a moment after a change, until aborted. */
export function watchSources(directories: readonly string[], signal: AbortSignal, changed: () => void) {
  let settling: NodeJS.Timeout | undefined = undefined;
  for (const directory of directories) {
    watch(directory, { recursive: true, signal }, (_event, file) => {
      if (file === null || !isSource(file)) return;
      clearTimeout(settling);
      settling = setTimeout(changed, 150);
    });
  }
  signal.addEventListener('abort', () => clearTimeout(settling));
}
