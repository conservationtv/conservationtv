import { resolve } from 'node:path';
import { BINARY_VARIANTS, isBinaryVariant, seedBinaryCache } from '@conservationtv/agent-api/binaries';

// Fills a binary cache for the agent (AGENT_BINARY_CACHE) with a variant's binaries, for the platform it runs on: the
// image's build runs it for the platform it's built for (docker/Dockerfile).
//   node seed.js <lite|publisher|heavy> <directory>

const [variant, directory] = process.argv.slice(2);
if (variant === undefined || directory === undefined || !isBinaryVariant(variant)) {
  const variants = Object.keys(BINARY_VARIANTS).join('|');
  console.error(`Usage: seed <${variants}> <directory>`);
  process.exit(2);
}

const { installed, skipped } = await seedBinaryCache(resolve(directory), variant, AbortSignal.timeout(10 * 60_000));
console.log(`${variant}: installed ${installed.join(', ') || 'nothing'}`);
if (skipped.length > 0)
  console.log(`${variant}: no release for ${process.platform}-${process.arch}: ${skipped.join(', ')}`);
