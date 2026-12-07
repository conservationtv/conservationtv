import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Controllers, SystemSpec } from '@conservationtv/converge';
import { getLogger } from '@logtape/logtape';
import { z } from 'zod';

const logger = getLogger(['agent', 'spec']);

const SavedSchema = z.record(z.string(), z.unknown());
type Saved = z.output<typeof SavedSchema>;

/** Where the system's spec is saved, and how it is read back. */
export interface SpecFile<R extends Controllers> {
  /** The spec last saved, each key that still parses; undefined when nothing was saved, or it can't be read. */
  restore(): Promise<SystemSpec<R> | undefined>;
  /**
   * Saves `spec`, replacing what was saved whole, so a save interrupted at any point leaves the previous one. A save
   * that fails is logged rather than thrown: the agent keeps following the studio, and restores an older spec next
   * time, which the studio configuration then corrects.
   */
  sink(spec: SystemSpec<R>): Promise<void>;
}

export function specFile<R extends Controllers>(path: string, controllers: R): SpecFile<R> {
  return {
    restore: () => restore(path, controllers),
    sink: spec => sink(path, spec)
  };
}

async function restore<R extends Controllers>(path: string, controllers: R): Promise<SystemSpec<R> | undefined> {
  const saved = await read(path);
  if (saved === undefined) return undefined;
  const spec: Saved = {};
  for (const [key, value] of Object.entries(saved)) {
    const controller = Object.hasOwn(controllers, key) ? controllers[key] : undefined;
    const parsed = controller?.spec.safeParse(value);
    if (parsed?.success) spec[key] = parsed.data;
    else logger.warn('Left {key} out of the saved spec: it no longer parses', { key, path });
  }
  // SAFETY: `spec` holds only keys of `controllers`, each parsed by that controller's own schema.
  return spec as SystemSpec<R>;
}

async function read(path: string): Promise<Saved | undefined> {
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT')
      logger.error('Starting without the saved spec: {path} could not be read: {error}', { path, error });
    return undefined;
  });
  if (text === undefined) return undefined;
  try {
    return SavedSchema.parse(JSON.parse(text));
  } catch (error) {
    logger.error('Starting without the saved spec: {path} is not one: {error}', { path, error });
    return undefined;
  }
}

async function sink<Spec>(path: string, spec: Spec): Promise<void> {
  const written = `${path}.${randomUUID()}`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(written, JSON.stringify(spec, null, 2), { mode: 0o600 });
    await rename(written, path);
  } catch (error) {
    logger.error('Saving the spec to {path} failed: {error}', { path, error });
    await rm(written, { force: true }).catch(() => undefined);
  }
}
