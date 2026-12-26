import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Browser, CDPSession, Frame, Page } from 'playwright';
import { extractPage, shifted, type Box, type Node } from './extract.ts';
import { CURSOR } from './cursor.ts';

// One film being recorded: the real app, moved on by hand a sixtieth of a second at a time, so every frame is the
// frame the app draws at that moment however slow this machine is. The page's timers and animation frames run on
// Playwright's clock, and its CSS and Web Animations are held and set to the same time.

export const FPS = 60;
export type Theme = 'light' | 'dark';
export type Point = [number, number];

export interface Size {
  width: number;
  height: number;
}

/** An element shown on the film's stage. */
export interface Part {
  /** Every element this finds is shown, for as long as it is there. */
  at: string;
  /**
   * `card`: it has a background of its own, which is lifted off the ground.
   * `over`: likewise, for one that opens over other parts: a dialog, say.
   * `page`: the whole page, without its backgrounds. Otherwise it is shown just as it is.
   * In a clear film, the background of any page, card, section or dialog in a part is left out.
   */
  as?: 'card' | 'over' | 'page';
  /** The window it is in, by its frame's name, where a film shows two apps side by side (beside.ts). */
  in?: string;
}

/** How a film is framed. What isn't said is worked out from where its parts go. */
export interface Staging {
  parts: Part[];
  /** What is taken out of the page before it starts, so that the rest closes up: what is in or between the parts, but has no part in the film. */
  without?: string[];
  /** Puts a lifted panel behind the parts, this far around them, for those with no background of their own. */
  sheet?: number;
  /** Has that panel go behind everywhere the parts are over the film, rather than where they start: for a page that arrives, or gives way to another. */
  sheetAll?: boolean;
  /** How close the camera comes at most: 4.2 by default. */
  closest?: number;
  /** How far to hold the pointer from where it was, clear of the words under it. */
  nudge?: Point;
  /** Leaves the pointer out, where nothing is pointed at. */
  noPointer?: boolean;
}

/** From a moment on, what the camera looks at: a box to fit in the frame, or a point at so many times its size. */
export interface Look {
  at: number;
  box?: Box;
  on?: Point;
  zoom?: number;
}

/** How the pointer goes to what it presses: how far across and down it, and how long it takes. */
export interface Approach {
  across?: number;
  down?: number;
  seconds?: number;
}

export interface Waypoint {
  /** When the pointer sets off and arrives, in seconds, and where to. */
  from: number;
  to: number;
  x: number;
  y: number;
}

/** An element as it is kept: once for all the frames it is the same in, with what it holds by number. */
interface Kept extends Omit<Node, 'k'> {
  k?: number[];
}

/** What a film is drawn from: the app's layout in every frame, and where the pointer went. */
export interface Take {
  id: string;
  theme: Theme;
  width: number;
  height: number;
  fps: number;
  frames: number;
  start: Point;
  pointer: Waypoint[];
  /** The pointer's look (CSS's `cursor`) from each frame it changes on. */
  cursors: [number, string][];
  /** When the button was down. */
  presses: Point[];
  looks: Look[];
  staging: Staging;
  nodes: Kept[];
  /** Each frame's page, by its number among the nodes. */
  track: number[];
}

export interface StageOptions {
  id: string;
  theme: Theme;
  viewport: Size;
  staging: Staging;
  start: Point;
  out: string;
  /** Keeps a picture and the whole layout of every twelfth frame too, to check the film against. */
  check: boolean;
}

/** The time the pages' clocks stand at: the scenarios' own (apps/studio/scenarios/src/world/generate.ts). */
export const NOW = new Date('2026-06-01T10:30:00.000Z');

/** How a hand moves: off gently, quickest halfway, in gently (the minimum-jerk curve). films/src/take.rs agrees. */
const reach = (p: number) => p * p * p * (10 - 15 * p + 6 * p * p);

/** Puts the pointer on the page, and keeps time for the caret, which starts a blink afresh with each change. */
function dress(markup: string) {
  const cursor = document.createElement('div');
  cursor.dataset.filmSkip = '';
  cursor.id = 'film-cursor';
  cursor.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;line-height:0';
  cursor.innerHTML = markup;
  document.documentElement.append(cursor);
  const style = document.createElement('style');
  // The browser blinks its caret by a clock of its own, so the film draws one instead.
  style.textContent = '* { caret-color: transparent !important }';
  document.head.append(style);
  for (const event of ['input', 'focusin', 'selectionchange'])
    document.addEventListener(event, () => (globalThis.filmTyped = performance.now()), true);
  globalThis.filmWheeled = 0;
  document.addEventListener('wheel', () => (globalThis.filmWheeled! += 1), { capture: true, passive: true });
}

/** How far into being painted on the brushed logo is: read off how far its gradient has drifted (brushed-brand-mark.tsx). */
function brushed(): number {
  const x1 = document.querySelector('svg:has([id$="-bristles"]) linearGradient[id$="-fill"]')?.getAttribute('x1');
  if (x1 === null || x1 === undefined) return 0;
  const drifted = parseFloat(x1) / -36.3;
  const curve = (a: number, b: number, s: number) => 3 * (1 - s) ** 2 * s * a + 3 * (1 - s) * s * s * b + s ** 3;
  let [low, high] = [0, 1];
  for (let i = 0; i < 40; i++) {
    const middle = (low + high) / 2;
    if (curve(0, 1, middle) < drifted) low = middle;
    else high = middle;
  }
  return curve(0.42, 0.58, (low + high) / 2) * 6;
}

/** Lets React finish what it has scheduled, which it does by messages rather than timers. */
async function settle() {
  for (let i = 0; i < 4; i++)
    await new Promise<void>(done => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => done();
      port2.postMessage(null);
    });
}

/** Waits for what the page is still to load to be drawn from, and says whether there was any. */
async function awaited(): Promise<boolean> {
  const waits = globalThis.filmWaits ?? [];
  globalThis.filmWaits = [];
  await Promise.all(waits);
  return waits.length > 0;
}

/** Has the page's videos keep the film's time, each from where it is when the film first sees it play, 30 times a second. */
async function screen(now: number) {
  const videos = [...document.querySelectorAll('video')].filter(({ duration }) => duration > 0 && duration < Infinity);
  const shown = videos.map(async video => {
    if (!video.paused) {
      video.pause();
      video.dataset.filmFrom = String(video.currentTime - now);
    }
    const from = video.dataset.filmFrom;
    if (from === undefined) return;
    const at = Math.max(0, Math.round((Number(from) + now) * 30) / 30) % video.duration;
    if (Math.abs(at - video.currentTime) < 0.01) return;
    const there = new Promise(done => video.addEventListener('seeked', done, { once: true }));
    video.currentTime = at;
    await there;
  });
  await Promise.all(shown);
}

declare global {
  var filmHeld: WeakSet<Animation> | undefined;
  /** Has what a page draws in its own time, as a scan is in WebGL, drawn as it is now: each frame waits for it. */
  var filmDraw: (() => Promise<void>) | undefined;
  /** How many turns of the wheel the page has had. */
  var filmWheeled: number | undefined;
}

/**
 * Takes hold of every animation on the page, new ones from their first frame, and moves each on by `ms`, to its end at most.
 */
function holdAnimations([ms, filming]: readonly [number, boolean]) {
  globalThis.filmHeld = globalThis.filmHeld ?? new WeakSet();
  const held = globalThis.filmHeld;
  // One already running as filming begins carries on; one that began since the last frame starts with this one,
  // whatever time this machine took over it.
  // One that goes by how far something is scrolled, rather than by time, does so still.
  for (const animation of document.getAnimations().filter(({ timeline }) => timeline === document.timeline)) {
    // A new one is stopped where it is, or at its start; one held already is moved on, and finished at its end.
    const at = Number(animation.currentTime ?? 0);
    if (!held.has(animation)) {
      held.add(animation);
      animation.pause();
      animation.currentTime = filming ? 0 : at;
    } else if (ms > 0) {
      const end = Number(animation.effect?.getComputedTiming().endTime ?? Infinity);
      if (at + ms >= end) animation.finish();
      else animation.currentTime = at + ms;
    }
  }
}

/**
 * Keeps animations begun from now on from being told when they began: Motion says so by the page's clock, which would
 * set a held one going again by the browser's own, to its end at once.
 */
function untimed() {
  const animate = Element.prototype.animate;
  Element.prototype.animate = function (...args) {
    const animation = animate.apply(this, args);
    Object.defineProperty(animation, 'startTime', { get: () => null, set: () => undefined, configurable: true });
    return animation;
  };
}

/** The pointer's look over whatever is under it; nothing where the window isn't. */
function cursorAt([x, y]: Point): string {
  const under = document.elementFromPoint(x, y);
  return under ? getComputedStyle(under).cursor : '';
}

/** The films' monospaced font, which the page is laid out in too: each system's own is another width. */
const MONOSPACE = ['Regular', 'Bold'].map(name =>
  readFileSync(new URL(`../films/media/LiberationMono-${name}.ttf`, import.meta.url), 'base64')
);

/** Runs in the page: has the font the film is drawn in stand for the system's. */
function monospace([regular, bold]: string[]) {
  const load = (font: string, weight: string) => {
    const bytes = Uint8Array.from(atob(font), character => character.charCodeAt(0));
    document.fonts.add(new FontFace('Film Mono', bytes, { weight }));
  };
  load(regular, '100 500');
  load(bold, '600 900');
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    `:root { --font-mono: 'Film Mono', monospace !important; --default-mono-font-family: 'Film Mono', monospace !important }`
  );
  document.adoptedStyleSheets.push(sheet);
}

export class Stage {
  readonly page: Page;
  readonly take: Take;
  private readonly options: StageOptions;
  private readonly folder: string;
  /** What the film calls its parts, by the window each is in. */
  private readonly names: Map<string, Record<string, string>>;
  /** The windows within the page, and where each is. */
  private windows: [Frame, Point][] = [];
  private readonly kept = new Map<string, number>();
  private where: Point;
  private session: CDPSession | undefined;
  private filming = false;
  private brush = 0;
  private gripping = false;

  private constructor(page: Page, options: StageOptions) {
    this.page = page;
    this.options = options;
    this.where = options.start;
    const { id, theme, viewport, start, staging, out } = options;
    this.names = new Map([['', {}]]);
    for (const [i, { at, in: window = '' }] of staging.parts.entries())
      this.names.set(window, { ...this.names.get(window), [`part.${i}`]: at });
    this.take = {
      id,
      theme,
      ...viewport,
      fps: FPS,
      frames: 0,
      start,
      pointer: [],
      cursors: [],
      presses: [],
      looks: [],
      staging,
      nodes: [],
      track: []
    };
    this.folder = join(out, `${id}-${theme}`);
    rmSync(this.folder, { recursive: true, force: true });
    mkdirSync(join(this.folder, 'pictures'), { recursive: true });
  }

  static async open(browser: Browser, options: StageOptions): Promise<Stage> {
    const context = await browser.newContext({
      viewport: options.viewport,
      deviceScaleFactor: 2,
      colorScheme: options.theme,
      locale: 'en-GB',
      timezoneId: 'Europe/London',
      permissions: ['clipboard-read', 'clipboard-write']
    });
    await context.addInitScript(monospace, MONOSPACE);
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    page.on('pageerror', error => console.error(`  ${options.id}: ${error.message}`));
    page.on('console', message => {
      if (/not simulated/u.test(message.text())) console.error(`  ${options.id}: ${message.text().split('\n')[0]}`);
    });
    await page.clock.install({ time: NOW });
    return new Stage(page, options);
  }

  /** The time, in seconds from the first frame. */
  get now() {
    return this.take.frames / FPS;
  }

  /** Stops the clock where it is and puts the pointer on the page: the film starts with the next frame. */
  async begin() {
    const { without = [] } = this.options.staging;
    if (without.length > 0) {
      const content = `${without.join()} { display: none !important }`;
      for (const frame of this.page.frames()) await frame.addStyleTag({ content });
      await this.page.waitForTimeout(100);
    }
    for (const frame of this.page.frames()) {
      if (!frame.parentFrame()) continue;
      const box = await (await frame.frameElement()).boundingBox();
      if (box) this.windows.push([frame, [box.x, box.y]]);
    }
    // Ahead by more than a busy machine takes to get from the one call to the other.
    const now = await this.page.evaluate(() => Date.now());
    await this.page.clock.pauseAt(now + 1500);
    await this.everywhere(frame => frame.evaluate(untimed));
    await this.holdBy(0);
    this.filming = true;
    this.brush = Math.max(...(await this.everywhere(frame => frame.evaluate(brushed))));
    await this.everywhere(frame => frame.evaluate(dress, frame.parentFrame() ? '' : CURSOR));
    await this.point();
  }

  /**
   * From now, or `after` seconds from now, the camera looks at what a selector finds. It takes 0.8 s to get there, so to have it there as something opens, call this then with `after` at -0.6.
   */
  async look(selector: string, after = 0) {
    this.take.looks.push({ at: Math.max(0, this.now + after), box: await this.box(selector) });
  }

  /** The same, at a point at so many times its size. */
  aim(on: Point, zoom: number, after = 0) {
    this.take.looks.push({ at: Math.max(0, this.now + after), on, zoom });
  }

  /** The box around everything a selector finds. */
  async box(selector: string): Promise<Box> {
    const boxes = await Promise.all((await this.page.locator(selector).all()).map(found => found.boundingBox()));
    const seen = boxes.filter(box => box !== null);
    if (seen.length === 0) throw new Error(`${this.options.id}: nothing at ${selector}`);
    const [left, top] = [Math.min(...seen.map(({ x }) => x)), Math.min(...seen.map(({ y }) => y))];
    const right = Math.max(...seen.map(({ x, width }) => x + width));
    const bottom = Math.max(...seen.map(({ y, height }) => y + height));
    return [left, top, right - left, bottom - top];
  }

  /** The middle of an element, or a point part of the way across it. */
  async at(selector: string, across = 0.5, down = 0.5): Promise<Point> {
    const box = await this.page.locator(selector).first().boundingBox();
    if (!box) throw new Error(`${this.options.id}: nothing at ${selector}`);
    return [Math.round(box.x + box.width * across), Math.round(box.y + box.height * down)];
  }

  async hold(seconds: number) {
    for (let i = Math.round(seconds * FPS); i > 0; i--) await this.step();
  }

  async move([x, y]: Point, seconds: number) {
    const [x0, y0] = this.where;
    const from = this.now;
    const count = Math.round(seconds * FPS);
    this.take.pointer.push({ from, to: from + count / FPS, x, y });
    for (let i = 1; i <= count; i++) {
      await this.shoot();
      const p = reach(i / count);
      this.where = [x0 + (x - x0) * p, y0 + (y - y0) * p];
      await this.point();
      await this.advance();
    }
  }

  async down() {
    this.take.presses.push([this.now, 1e6]);
    await this.page.mouse.down();
  }

  /** Presses to drag, which shows as a closed hand until it is let go, whatever is under the pointer meanwhile. */
  async grab() {
    this.gripping = true;
    await this.down();
  }

  async up() {
    this.gripping = false;
    const press = this.take.presses.at(-1);
    if (press) press[1] = this.now;
    await this.page.mouse.up();
  }

  /** A press: down for a twelfth of a second, as a click is. */
  async press() {
    await this.down();
    await this.hold(5 / FPS);
    await this.up();
  }

  /** Goes to an element and presses it: `seconds` to get there, and a breath before. */
  async click(selector: string, { across = 0.5, down = 0.5, seconds = 0.6 }: Approach = {}) {
    await this.move(await this.at(selector, across, down), seconds);
    await this.hold(0.15);
    await this.press();
  }

  /** Types into what has the focus, as a quick typist does: evenly enough, but not like a machine. */
  async type(text: string, each = 0.07) {
    for (const [i, char] of [...text].entries()) {
      await this.page.keyboard.type(char);
      await this.hold(each * (1 + 0.45 * Math.sin(i * 2.4) + (char === ' ' ? 0.3 : 0)));
    }
  }

  /** Turns the wheel under the pointer, easing in and out: down, or to the right. */
  async scroll(by: number, seconds: number, way: 'down' | 'right' = 'down') {
    const count = Math.round(seconds * FPS);
    for (let i = 1; i <= count; i++) {
      await this.shoot();
      await this.wheel(by * (reach(i / count) - reach((i - 1) / count)), way);
      await this.advance();
    }
  }

  async close() {
    writeFileSync(join(this.folder, 'take.json.gz'), gzipSync(JSON.stringify(this.take)));
    await this.page.context().close();
  }

  /** Turns the wheel, and waits for the page to have it: the browser hands it over in its own time, before a frame. */
  private async wheel(by: number, way: 'down' | 'right') {
    const had = async () => {
      const counts = await this.everywhere(frame => frame.evaluate(() => globalThis.filmWheeled ?? 0));
      return counts.reduce((sum, count) => sum + count, 0);
    };
    const before = await had();
    await (way === 'right' ? this.page.mouse.wheel(by, 0) : this.page.mouse.wheel(0, by));
    // Some too slight to count never come.
    for (const until = Date.now() + 100; Date.now() < until && (await had()) === before;);
  }

  private async point() {
    await this.page.mouse.move(...this.where);
    await this.page.evaluate(([left, top]) => {
      const cursor = document.getElementById('film-cursor');
      if (cursor) cursor.style.transform = `translate(${left}px, ${top}px)`;
    }, this.where);
  }

  /** Whether this frame is one to check the film against. */
  private get checked() {
    return this.options.check && this.take.frames % 12 === 0;
  }

  private async step() {
    await this.shoot();
    await this.advance();
  }

  private async shoot() {
    await this.everywhere(frame => frame.evaluate(settle));
    await this.holdBy(0);
    await this.everywhere(frame => frame.evaluate(() => globalThis.filmDraw?.()));
    await this.everywhere(frame => frame.evaluate(screen, this.now));
    await this.keep();
    if (this.checked) await this.picture();
  }

  private async picture() {
    const name = String(this.take.frames).padStart(5, '0');
    // Lossless, and quick to encode.
    this.session = this.session ?? (await this.page.context().newCDPSession(this.page));
    // The window, wherever the page is scrolled to in it.
    const [x, y] = await this.page.evaluate(() => [scrollX, scrollY]);
    const { data } = await this.session.send('Page.captureScreenshot', {
      format: 'png',
      optimizeForSpeed: true,
      clip: { x, y, width: this.take.width, height: this.take.height, scale: 2 }
    });
    writeFileSync(join(this.folder, `${name}.png`), data, 'base64');
  }

  /** Keeps this frame's layout, its pictures and the pointer's look. */
  private async keep() {
    await this.everywhere(frame => frame.evaluate(brush => (globalThis.filmBrush = brush), this.brush + this.now));
    // A window the page has closed since is no longer on it.
    this.windows = this.windows.filter(([frame]) => !frame.isDetached());
    const wanted = { names: this.names.get('')!, whole: this.checked };
    let page = await this.page.evaluate(extractPage, wanted);
    // Pictures behind boxes are only there to be kept once they have been asked for.
    if (await this.page.evaluate(awaited)) page = await this.page.evaluate(extractPage, wanted);
    for (const [frame, by] of this.windows) {
      const names = this.names.get(frame.name()) ?? {};
      const window = await frame.evaluate(extractPage, { names, whole: this.checked });
      page.k = [...(page.k ?? []), shifted({ ...window, clip: true }, by)];
    }
    this.take.track.push(this.intern(page));
    const pictures = await this.everywhere(frame =>
      frame.evaluate(() => {
        const found = [...(globalThis.filmNew ?? [])];
        globalThis.filmNew?.clear();
        return found;
      })
    );
    for (const [id, url] of pictures.flat()) {
      const [, kind, data] = /^data:image\/(\w+);base64,(.*)$/su.exec(url)!;
      writeFileSync(join(this.folder, 'pictures', `${id}.${kind}`), data, 'base64');
    }
    const cursor = this.gripping ? 'grabbing' : await this.cursor();
    if (cursor !== this.take.cursors.at(-1)?.[1]) this.take.cursors.push([this.take.frames, cursor]);
  }

  /** Does something in the page and in each window within it. */
  private async everywhere<T>(what: (frame: Frame) => Promise<T>): Promise<T[]> {
    // One the page closes meanwhile, as when a show's layer goes, has nothing more to say.
    const windows = this.windows.map(
      // complexity: a frame that fails has either gone, which is nothing, or failed.
      async ([frame]) => {
        try {
          return frame.isDetached() ? [] : [await what(frame)];
        } catch (error) {
          if (frame.isDetached() && !this.page.isClosed()) return [];
          throw error;
        }
      }
    );
    const [page, ...others] = await Promise.all([what(this.page.mainFrame()).then(own => [own]), ...windows]);
    return [...page, ...others.flatMap(own => own)];
  }

  /** The pointer's look where it is, in the page or the window it is over. */
  private async cursor(): Promise<string> {
    const [x, y] = this.where;
    for (const [frame, [left, top]] of this.windows) {
      const look = await frame.evaluate(cursorAt, [x - left, y - top] satisfies Point);
      if (look) return look;
    }
    return (await this.page.evaluate(cursorAt, this.where)) || 'default';
  }

  private intern({ k, ...own }: Node): number {
    const node: Kept = { ...own, ...(k && { k: k.map(child => this.intern(child)) }) };
    const key = createHash('sha1').update(JSON.stringify(node)).digest('base64');
    const known = this.kept.get(key);
    if (known !== undefined) return known;
    this.kept.set(key, this.take.nodes.length);
    return this.take.nodes.push(node) - 1;
  }

  private async advance() {
    this.take.frames += 1;
    // Whole milliseconds, 50 to every 3 frames, so none are lost.
    const ms = Math.round((this.take.frames * 1000) / FPS) - Math.round(((this.take.frames - 1) * 1000) / FPS);
    await this.holdBy(1000 / FPS);
    await this.page.clock.runFor(ms);
  }

  private async holdBy(ms: number) {
    await this.everywhere(frame => frame.evaluate(holdAnimations, [ms, this.filming] as const));
  }
}
