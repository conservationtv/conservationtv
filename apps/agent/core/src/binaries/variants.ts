import { BinaryStore, type Binary, type Manifest, platform } from '@conservationtv/converge/binaries';
import { MEDIAMTX_MANIFEST, mediamtxBinary } from './mediamtx.ts';
import { MOQ_MANIFEST, moqBinary } from './moq.ts';
import { OBS_MANIFEST, obsBinary } from './obs.ts';

/** A binary the agent runs, with the release it runs. */
interface Release {
  binary: Binary;
  manifest: Manifest;
}

const MEDIAMTX: Release = { binary: mediamtxBinary, manifest: MEDIAMTX_MANIFEST };
const MOQ: Release = { binary: moqBinary, manifest: MOQ_MANIFEST };
const OBS: Release = { binary: obsBinary, manifest: OBS_MANIFEST };

/**
 * Which binaries a build of the agent carries in its cache (config.ts, `binaryCache`), for the platform it's built for:
 *
 *   lite       a gateway's: MediaMTX and the moq CLI its publishers run;
 *   publisher  a show output's: OBS, with the MediaMTX and moq it relays through;
 *   heavy      every binary the agent runs, whatever it's used as.
 *
 * Each carries only what has a release for its platform: OBS has none for Linux, so no image carries it. Whatever a
 * build doesn't carry, the agent downloads when it first needs it, as it would with no cache at all.
 */
export const BINARY_VARIANTS = {
  lite: [MEDIAMTX, MOQ],
  publisher: [OBS, MEDIAMTX, MOQ],
  heavy: [OBS, MEDIAMTX, MOQ]
} as const satisfies Record<string, Release[]>;
export type BinaryVariant = keyof typeof BINARY_VARIANTS;

export function isBinaryVariant(name: string): name is BinaryVariant {
  return Object.hasOwn(BINARY_VARIANTS, name);
}

/** What seeding a cache did: each binary as `name version`. */
export interface Seeded {
  installed: string[];
  /** Those with no release for this platform. */
  skipped: string[];
}

/**
 * Installs `variant`'s binaries for this platform into `directory`, for the agent to use as its binary cache. Returns
 * what it installed and what has no release for this platform.
 */
export async function seedBinaryCache(directory: string, variant: BinaryVariant, signal: AbortSignal): Promise<Seeded> {
  const store = new BinaryStore({ directory });
  const installed: string[] = [];
  const skipped: string[] = [];
  for (const { binary, manifest } of BINARY_VARIANTS[variant]) {
    const label = `${manifest.name} ${manifest.version}`;
    if (manifest.artifacts[platform()] === undefined) {
      skipped.push(label);
      continue;
    }
    await store.install(binary, manifest, signal);
    installed.push(label);
  }
  return { installed, skipped };
}
