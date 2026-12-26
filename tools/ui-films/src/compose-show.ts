import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Composes a show as the studio's API does (apps/studio/api/src/shows/host.tsx), from the same code: a process of its
// own (studio-shows.ts), as what a show is drawn from is JSX, which Node doesn't run by itself. Each line it is given
// is one thing to compose, and each it writes is the messages a page following it is sent.

/* oxlint-disable typescript/no-explicit-any -- run by tsx beside the packages it loads, which this project has no types of. */

const SHOWS = fileURLToPath(new URL('../../../packages/shows/', import.meta.url));
const load = (name: string): Promise<any> => {
  const found = createRequire(join(SHOWS, 'package.json')).resolve(name);
  return import(pathToFileURL(found).href);
};
const [{ Broadcast, layerComposition }, { compose, encodeStreamMessage, loadYoga }, { createElement }] =
  await Promise.all([
    import(pathToFileURL(join(SHOWS, 'src/index.ts')).href),
    load('@strangecyan/vignette'),
    load('react')
  ]);
const yoga = createRequire(join(SHOWS, 'package.json')).resolve('@strangecyan/vignette/yoga.wasm');
const layout = await loadYoga(await WebAssembly.compile(readFileSync(yoga)));

const folder = join(SHOWS, 'src/assets');
const hashOf = (bytes: Buffer) => `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
const entries = readdirSync(folder, { recursive: true, encoding: 'utf8' })
  .filter(name => /\.(?:woff2|png)$/u.test(name))
  .map(name => ({
    name,
    hash: hashOf(readFileSync(join(folder, name)))
  }));
const assets = { version: 'film', entries };
const frameBuild = hashOf(Buffer.from('film'));

for await (const line of createInterface({ input: process.stdin })) {
  const { id, state, frames, layer, mix, serve, revision } = JSON.parse(line);
  const element = layer
    ? layerComposition(layer.composition).compose(id, layer.params, { mix })
    : createElement(Broadcast, { id, state, frames });
  const composer = compose(element, { revision, assets, serve, frameBuild, layout });
  const messages: unknown[] = await composer.bootstrap();
  composer.dispose();
  process.stdout.write(`${JSON.stringify(messages.map(message => encodeStreamMessage(message)))}\n`);
}
