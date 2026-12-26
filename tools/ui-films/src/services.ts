import type { Page } from 'playwright';
import { marked } from './studio-parts.ts';

// What the studio doesn't have yet, for a reel: YouTube and Instagram connected with a button of their own, as Twitch
// is, and listed with their own logos. The app takes both by their server URL and stream key
// (`getstarted-add-destination` is the film of that). Everything here is made from what the page has for Twitch.

interface Known {
  logo: string;
  at: string;
}

/** Each one's logo (Phosphor's, as the app's other icons are), and where its channel is. */
const SERVICES = {
  YouTube: {
    logo: 'M164.44,121.34l-48-32A8,8,0,0,0,104,96v64a8,8,0,0,0,12.44,6.66l48-32a8,8,0,0,0,0-13.32ZM120,145.05V111l25.58,17ZM234.33,69.52a24,24,0,0,0-14.49-16.4C185.56,39.88,131,40,128,40s-57.56-.12-91.84,13.12a24,24,0,0,0-14.49,16.4C19.08,79.5,16,97.74,16,128s3.08,48.5,5.67,58.48a24,24,0,0,0,14.49,16.41C69,215.56,120.4,216,127.34,216h1.32c6.94,0,58.37-.44,91.18-13.11a24,24,0,0,0,14.49-16.41c2.59-10,5.67-28.22,5.67-58.48S236.92,79.5,234.33,69.52Zm-15.49,113a8,8,0,0,1-4.77,5.49c-31.65,12.22-85.48,12-86,12H128c-.54,0-54.33.2-86-12a8,8,0,0,1-4.77-5.49C34.8,173.39,32,156.57,32,128s2.8-45.39,5.16-54.47A8,8,0,0,1,41.93,68c30.52-11.79,81.66-12,85.85-12h.27c.54,0,54.38-.18,86,12a8,8,0,0,1,4.77,5.49C221.2,82.61,224,99.43,224,128S221.2,173.39,218.84,182.47Z',
    at: 'youtube.com/@simulosanctuary'
  },
  Instagram: {
    logo: 'M128,80a48,48,0,1,0,48,48A48.05,48.05,0,0,0,128,80Zm0,80a32,32,0,1,1,32-32A32,32,0,0,1,128,160ZM176,24H80A56.06,56.06,0,0,0,24,80v96a56.06,56.06,0,0,0,56,56h96a56.06,56.06,0,0,0,56-56V80A56.06,56.06,0,0,0,176,24Zm40,152a40,40,0,0,1-40,40H80a40,40,0,0,1-40-40V80A40,40,0,0,1,80,40h96a40,40,0,0,1,40,40ZM192,76a12,12,0,1,1-12-12A12,12,0,0,1,192,76Z',
    at: 'instagram.com/simulosanctuary'
  }
} satisfies Record<string, Known>;
export type Service = keyof typeof SERVICES;

/** The button that connects one. */
export const connects = (service: Service) => `[data-service="${service}"]`;

/** Keeps each service's own logo beside its name, and its address under it, as the page changes. */
export const keepLogos = (page: Page) =>
  page.evaluate(services => {
    // complexity: whatever says a service's name has its logo, and a row of the list its address too.
    const dress = (name: string, { logo, at }: Known) => {
      const said = [...document.querySelectorAll('main *')].filter(
        element => !element.childElementCount && element.textContent === name
      );
      for (const element of said) {
        const item = element.closest(':has(svg)')!;
        const icon = item.querySelector('svg')!;
        if (!icon.querySelector(`path[d="${logo}"]`)) icon.innerHTML = `<path d="${logo}"/>`;
        const under = item.querySelector('[data-slot="item-description"]');
        if (under && under.textContent !== at) under.textContent = at;
      }
    };
    const all = () => {
      for (const [name, service] of Object.entries(services)) dress(name, service);
    };
    all();
    new MutationObserver(all).observe(document.body, { childList: true, subtree: true });
  }, SERVICES);

/** Puts a button for each under Twitch's (marked `twitch`), all as wide. */
export const offerServices = (page: Page) =>
  page.evaluate(
    ([twitch, services]) => {
      const own = document.querySelector<HTMLElement>(twitch)!;
      Object.assign(own.parentElement!.style, { gap: '24px', width: '168px', alignItems: 'stretch' });
      for (const [name, { logo }] of Object.entries(services).toReversed()) {
        // SAFETY: a copy of an element is one of the same kind.
        const button = own.cloneNode(true) as HTMLElement;
        delete button.dataset.film;
        button.dataset.service = name;
        button.querySelector('svg')!.innerHTML = `<path d="${logo}"/>`;
        [...button.childNodes].find(node => node.nodeType === 3)!.textContent = `Connect ${name}`;
        own.after(button);
      }
    },
    [marked('twitch'), SERVICES] as const
  );

/** Keeps the spinner Twitch's button has while it waits, for the others'. */
export const keepSpinner = (page: Page) =>
  page.evaluate(
    twitch => void (globalThis.filmSpinner = document.querySelector(`${twitch} [data-slot="button-loading"]`)!),
    marked('twitch')
  );

/** Has a service's button wait, as Twitch's does while it is asked, or no longer. `keepSpinner` comes first. */
export const waits = (page: Page, service: Service, waiting: boolean) =>
  page.evaluate(
    ([selector, waiting]) => {
      const button = document.querySelector<HTMLElement>(selector)!;
      if (!waiting) {
        button.lastElementChild!.remove();
        button.replaceChildren(...button.firstElementChild!.childNodes);
        return;
      }
      const label = document.createElement('span');
      label.className = 'invisible contents';
      label.append(...button.childNodes);
      button.append(label, globalThis.filmSpinner!.cloneNode(true));
    },
    [connects(service), waiting] as const
  );

declare global {
  /** The app's own spinner, as its button shows it. */
  var filmSpinner: Element | undefined;
}
