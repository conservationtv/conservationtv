import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigFile } from '../src/gateway/streams/config-file.ts';

// MediaMTX's config is written one write at a time, each rendered as things are when its turn comes: a clock-trust
// update racing a spec update never leaves the stale config in the file.

const directory = mkdtempSync(join(tmpdir(), 'config-file-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("MediaMTX's config file", () => {
  it('ends with the latest config however its writes race', async () => {
    let state = 'spec 1';
    const rendered: string[] = [];
    let started: () => void = () => undefined;
    const rendering = new Promise<void>(resolve => (started = resolve));
    // The first render is slow, as a write for a clock trusted would be while a new spec lands.
    let slow = true;
    const file = new ConfigFile(join(directory, 'mediamtx.yml'), async () => {
      const seen = state;
      started();
      if (slow) {
        slow = false;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      rendered.push(seen);
      return seen;
    });
    const clockTrust = file.write();
    await rendering;
    state = 'spec 2';
    const spec = file.write();
    await Promise.all([clockTrust, spec]);
    // The second rendered only once the first was written: what it wrote, from the newer state, is what stays.
    expect(rendered).toEqual(['spec 1', 'spec 2']);
    expect(readFileSync(file.path, 'utf8')).toBe('spec 2');
  });

  it('carries on after a write that fails', async () => {
    let fail = true;
    const file = new ConfigFile(join(directory, 'other.yml'), async () => {
      if (fail) {
        fail = false;
        throw new Error('no spec');
      }
      return 'served';
    });
    await expect(file.write()).rejects.toThrow('no spec');
    await file.write();
    expect(readFileSync(file.path, 'utf8')).toBe('served');
  });
});
