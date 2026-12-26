import type { Frame, Page } from 'playwright';
import { originOf } from './apps.ts';
import { answerStudio, loadFonts } from './studio.ts';
import type { Point, Size } from './stage.ts';

// Two apps side by side in one film, each a window of its own within the page: a desktop app, and the studio in a
// browser beside it.

export type Name = 'app' | 'studio';

export interface Placed extends Size {
  at: Point;
}

/** What a selector finds in one of the windows. */
export const inside = (name: Name, selector: string) =>
  `iframe[name="${name}"] >> internal:control=enter-frame >> ${selector}`;

/** A page with the two windows on it, both still empty. */
export async function openBeside(page: Page, windows: Record<Name, Placed>): Promise<Record<Name, Frame>> {
  await answerStudio(page);
  const frames = Object.entries(windows).map(
    ([name, { at, width, height }]) =>
      `<iframe name="${name}" style="position:absolute;border:0;left:${at[0]}px;top:${at[1]}px;width:${width}px;height:${height}px"></iframe>`
  );
  const url = `${originOf('studio')}/film/beside`;
  await page.route(url, route =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><meta name="color-scheme" content="light dark"><body style="margin:0;background:none">${frames.join('')}</body>`
    })
  );
  await page.goto(url);
  return { app: page.frame('app')!, studio: page.frame('studio')! };
}

/** Where a window goes over the studio's page: so far across and down from the corner of what a selector finds there. */
export interface Beside extends Size {
  of: string;
  by: Point;
}

/**
 * A window over a page that is the studio already, still empty: for a film that opens the studio as any other does, with
 * what it shows of the other app beside what it shows of that.
 */
export async function windowBeside(page: Page, { of, by, width, height }: Beside): Promise<Frame> {
  const box = await page.locator(of).first().boundingBox();
  if (!box) throw new Error(`Nothing at ${of}`);
  const at = [Math.round(box.x + by[0]), Math.round(box.y + by[1])];
  await page.evaluate(
    ([left, top, width, height]) => {
      const frame = document.createElement('iframe');
      frame.name = 'app';
      frame.style.cssText = `position:fixed;border:0;z-index:2147483646;left:${left}px;top:${top}px;width:${width}px;height:${height}px`;
      // Beside the page's own body, which the app may hide or make inert.
      document.documentElement.append(frame);
    },
    [...at, width, height]
  );
  return page.frame('app')!;
}

/** Opens a window on a page, once it has stopped arriving. A desktop app's has its corners rounded, as the system does. */
export async function openWindow(frame: Frame, url: string, ready: string) {
  await frame.goto(url);
  await frame.locator(ready).first().waitFor();
  await loadFonts(frame);
  if (frame.name() === 'app')
    await frame.evaluate(() => (document.body.style.cssText += 'border-radius:12px;overflow:hidden'));
}
