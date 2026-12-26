import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium, type Browser } from 'playwright';
import { originOf, serve } from './apps.ts';
import { coverage, FILMS } from './films.ts';
import { Stage, type Theme } from './stage.ts';

// Records films: `node src/cli.ts [film…] [--theme light] [--jobs 4]`. Each film's frames go to out/<film>-<theme>/ and
// what its film is drawn from to take.json.gz among them.

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    theme: { type: 'string', multiple: true },
    jobs: { type: 'string', default: '4' },
    check: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false }
  }
});
if (values.list) {
  const { missing, unknown, ...counts } = coverage();
  console.log([...FILMS.keys()].join('\n'));
  console.log(counts);
  if (missing.length > 0) console.log(`Not filmed yet: ${missing.join(' ')}`);
  if (unknown.length > 0) console.log(`Not in the list: ${unknown.join(' ')}`);
  process.exit(unknown.length > 0 ? 1 : 0);
}
const ids = positionals.length > 0 ? positionals : [...FILMS.keys()];
const unknown = ids.filter(id => !FILMS.has(id));
if (unknown.length > 0) throw new Error(`No film ${unknown.join(', ')}: there are ${[...FILMS.keys()].join(', ')}`);
const THEMES: Theme[] = ['light', 'dark'];
const themes = THEMES.filter(theme => values.theme?.includes(theme) ?? true);

const out = fileURLToPath(new URL('../out', import.meta.url));

async function record(browser: Browser, id: string, theme: Theme) {
  const started = Date.now();
  const film = FILMS.get(id)!;
  const { viewport, staging, start } = film;
  const stage = await Stage.open(browser, { id, theme, viewport, staging, start, out, check: values.check });
  try {
    await film.open(stage.page);
    await stage.begin();
    await film.play(stage);
  } catch (error) {
    await stage.page.screenshot({ path: join(out, `${id}-${theme}-failed.png`) });
    throw error;
  }
  await stage.close();
  console.log(`${id} ${theme}: ${stage.take.frames} frames in ${((Date.now() - started) / 1000).toFixed(0)} s`);
}

const apps = new Set(ids.map(id => FILMS.get(id)!).flatMap(({ app, beside }) => (beside ? [app, beside] : [app])));
const stop = await serve(apps);
// Text laid out as macOS lays it out: unhinted, at its exact widths.
// And animated by the page alone: its compositor blinks a layer some of whose animations are held and some finished.
// On a Mac by the whole browser, as the small one Playwright runs otherwise draws nothing while the display sleeps.
const browser = await chromium.launch({
  channel: process.platform === 'darwin' ? 'chromium' : undefined,
  args: [
    '--font-render-hinting=none',
    '--disable-lcd-text',
    '--force-color-profile=srgb',
    '--disable-threaded-animation'
  ]
});
try {
  // Each app opened once first, as a dev server is slow to answer the first time, and several films at once would give up.
  for (const app of apps) {
    const page = await browser.newPage();
    await page.goto(originOf(app), { timeout: 90_000 });
    await page.close();
  }
  const queue = ids.flatMap(id => themes.map(theme => ({ id, theme })));
  let failed = false;
  await Promise.all(
    Array.from({ length: Number(values.jobs) }, async () => {
      for (let task = queue.shift(); task; task = queue.shift())
        await record(browser, task.id, task.theme).catch((error: Error) => {
          failed = true;
          console.error(`${task.id} ${task.theme}:`, error);
        });
    })
  );
  if (failed) process.exitCode = 1;
} finally {
  await browser.close();
  stop();
}
