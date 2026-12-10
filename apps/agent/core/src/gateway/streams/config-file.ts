import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { exclusive } from '@conservationtv/converge/process';

// MediaMTX's config file, written whenever what it serves changes: for a new spec, and for a camera's clock trusted or
// no longer, which come whenever they come. Each write renders the config as it is then, one write at a time, so one
// rendered from an older state never lands after one rendered from a newer: a clock-trust update racing a spec update
// cannot leave MediaMTX serving the stale config.

/** A config file, written from `render` one write at a time. */
export class ConfigFile {
  private readonly serially = exclusive();

  constructor(
    readonly path: string,
    private readonly render: () => Promise<string>
  ) {}

  /**
   * Writes the config as it renders now, after any write before it, and only when it has changed: a running MediaMTX
   * reloads the file whenever it is written.
   */
  write(): Promise<void> {
    return this.serially(async () => {
      const config = await this.render();
      await mkdir(dirname(this.path), { recursive: true });
      const written = await readFile(this.path, 'utf8').catch(() => undefined);
      if (written !== config) await writeFile(this.path, config);
    });
  }
}
