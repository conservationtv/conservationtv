import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

// Draws the canvas's grain (packages/ui's canvas.css) as a picture, at twice its size so it holds up close, into
// films/media.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const grain = decodeURIComponent(
  read('../../../packages/ui/src/styles/canvas.css').match(/data:image\/svg\+xml,([^"]*feTurbulence[^"]*)"/u)![1]
);
const media = new URL('../films/media/', import.meta.url);
mkdirSync(media, { recursive: true });
const browser = await chromium.launch({ args: ['--force-color-profile=srgb'] });
const page = await browser.newPage({ viewport: { width: 180, height: 180 }, deviceScaleFactor: 2 });
const src = `data:image/svg+xml;base64,${Buffer.from(grain).toString('base64')}`;
await page.setContent(`<style>*{margin:0}img{display:block;width:180px;height:180px}</style><img src="${src}">`);
await page.locator('img').evaluate((image: HTMLImageElement) => image.decode());
writeFileSync(new URL('grain.png', media), await page.screenshot({ omitBackground: true }));
await browser.close();
