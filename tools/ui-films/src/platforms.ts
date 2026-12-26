import type { Page } from 'playwright';

// Setting up a connector on Windows, macOS and Linux side by side, for a reel. The app offers its download for macOS, and
// for Linux the command to run it with Docker; the one for Windows, which the app says is coming, is made from macOS's.
// How far each download has got is the browser's to show, not the app's.

const WINDOWS =
  'M104,144v51.64a8,8,0,0,1-8,8,8.54,8.54,0,0,1-1.43-.13l-64-11.64A8,8,0,0,1,24,184V144a8,8,0,0,1,8-8H96A8,8,0,0,1,104,144Zm-2.87-89.78a8,8,0,0,0-6.56-1.73l-64,11.64A8,8,0,0,0,24,72v40a8,8,0,0,0,8,8H96a8,8,0,0,0,8-8V60.36A8,8,0,0,0,101.13,54.22ZM208,136H128a8,8,0,0,0-8,8v57.45a8,8,0,0,0,6.57,7.88l80,14.54A7.61,7.61,0,0,0,208,224a8,8,0,0,0,8-8V144A8,8,0,0,0,208,136Zm5.13-102.14a8,8,0,0,0-6.56-1.73l-80,14.55A8,8,0,0,0,120,54.55V112a8,8,0,0,0,8,8h80a8,8,0,0,0,8-8V40A8,8,0,0,0,213.13,33.86Z';
const APPLE =
  'M128.23,30A40,40,0,0,1,167,0h1a8,8,0,0,1,0,16h-1a24,24,0,0,0-23.24,18,8,8,0,1,1-15.5-4ZM223.3,169.59a8.07,8.07,0,0,0-2.8-3.4C203.53,154.53,200,134.64,200,120c0-17.67,13.47-33.06,21.5-40.67a8,8,0,0,0,0-11.62C208.82,55.74,187.82,48,168,48a72.23,72.23,0,0,0-40,12.13,71.56,71.56,0,0,0-90.71,9.09A74.63,74.63,0,0,0,16,123.4a127,127,0,0,0,40.14,89.73A39.8,39.8,0,0,0,83.59,224h87.68a39.84,39.84,0,0,0,29.12-12.57,125,125,0,0,0,17.82-24.6C225.23,174,224.33,172,223.3,169.59Z';
const LINUX =
  'M161.22,209.74a4,4,0,0,1-3.31,6.26H98.1a4,4,0,0,1-3.31-6.26,40,40,0,0,1,66.43,0Zm68.93,3.37a8.29,8.29,0,0,1-6.43,2.89H184.56a4,4,0,0,1-3.76-2.65,56,56,0,0,0-105.59,0A4,4,0,0,1,71.45,216H32.23a8.2,8.2,0,0,1-6.42-2.93A8,8,0,0,1,25.75,203c.06-.07,7.64-9.78,15.12-28.72C47.77,156.8,56,127.64,56,88a72,72,0,0,1,144,0c0,39.64,8.23,68.8,15.13,86.28,7.48,18.94,15.06,28.65,15.13,28.74A8,8,0,0,1,230.15,213.11ZM88,100a12,12,0,1,0,12-12A12,12,0,0,0,88,100Zm79.16,32.42a8,8,0,0,0-10.73-3.58L128,143.06,99.58,128.84a8,8,0,0,0-7.15,14.32l32,16a8,8,0,0,0,7.15,0l32-16A8,8,0,0,0,167.16,132.42ZM168,100a12,12,0,1,0-12,12A12,12,0,0,0,168,100Z';
const DONE =
  'M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm45.66,85.66-56,56a8,8,0,0,1-11.32,0l-24-24a8,8,0,0,1,11.32-11.32L112,148.69l50.34-50.35a8,8,0,0,1,11.32,11.32Z';

/** As the app gives it (`DockerCommand` in connector-step.tsx), a flag to a line, and named for the connector where the app has `agent`. */
const COMMAND = String.raw`docker run -d \
  --name conservationtv-connector \
  --network host \
  --restart unless-stopped \
  --env-file connector.env \
  ghcr.io/conservationtv/connector:publisher`;

export const SPLIT = '[data-split]';
export const downloads = (platform: 'windows' | 'macos') => `${SPLIT} [data-on="${platform}"] a`;

const STYLE = `
  ${SPLIT} { position: fixed; left: 24px; top: 24px; width: 812px; height: 300px; display: grid; grid-template-columns: 240px 240px 332px; z-index: 5 }
  ${SPLIT} > div { display: flex; flex-direction: column; align-items: center; gap: 16px; padding-top: 8px }
  ${SPLIT} > div + div { border-left: 1px solid rgb(200 190 186) }
  ${SPLIT} h3 { display: flex; flex-direction: column; align-items: center; gap: 6px; font-size: 18px; font-weight: 600 }
  ${SPLIT} h3 svg { width: 46px; height: 46px }
  ${SPLIT} [data-file] { width: 196px; font-size: 11.5px; opacity: 0; transition: opacity 0.2s }
  ${SPLIT} [data-file].going { opacity: 1 }
  ${SPLIT} [data-file] p { display: flex; align-items: center; justify-content: space-between; height: 18px }
  ${SPLIT} [data-file] svg { width: 15px; height: 15px; color: rgb(5 150 105); opacity: 0 }
  ${SPLIT} [data-file].done svg { opacity: 1 }
  ${SPLIT} [data-track] { height: 5px; margin-top: 6px; border-radius: 3px; background: rgb(226 219 215); overflow: hidden }
  ${SPLIT} [data-bar] { width: 0; height: 5px; border-radius: 3px; background: rgb(5 150 105) }
  ${SPLIT} [data-file].going [data-bar] { width: 100%; transition: width 1.5s cubic-bezier(0.3, 0.1, 0.5, 1) }
  ${SPLIT} pre { width: 304px; height: 168px; padding: 14px 13px; border-radius: 10px; background: rgb(46 38 33); color: rgb(243 236 231); font-size: 10.4px; line-height: 18px; white-space: pre }
  main nav[aria-label="Steps"] + div [role="status"] { position: fixed; left: 24px; top: 366px; width: 812px; justify-content: center; font-size: 19px !important; gap: 10px !important; z-index: 5 }
  main nav[aria-label="Steps"] + div [role="status"] svg { width: 24px; height: 24px }`;

/** Lays the three out, from the download the page has for macOS. */
export async function split(page: Page) {
  await page.addStyleTag({ content: STYLE });
  await page.evaluate(
    ([windows, apple, linux, done]) => {
      const own = document.querySelector('main a[href*="Agent-macos"]')!;
      const icon = (path: string) => `<svg viewBox="0 0 256 256" fill="currentColor"><path d="${path}"/></svg>`;
      const file = (name: string) =>
        `<div data-file><p>${name}${icon(done)}</p><div data-track><div data-bar></div></div></div>`;
      const made = document.createElement('div');
      made.dataset.split = '';
      made.innerHTML = `
        <div data-on="windows"><h3>${icon(windows)}Windows</h3>${own.outerHTML.replace('macOS', 'Windows')}${file('Conservation.tv Connector.exe')}</div>
        <div data-on="macos"><h3>${icon(apple)}macOS</h3>${own.outerHTML}${file('Conservation.tv Connector.zip')}</div>
        <div data-on="linux"><h3>${icon(linux)}Linux</h3><pre class="font-mono">$ </pre></div>`;
      document.querySelector('main')!.append(made);
    },
    [WINDOWS, APPLE, LINUX, DONE] as const
  );
}

/** Has a download get going, and finish by itself. */
export const download = (page: Page, platform: 'windows' | 'macos') =>
  page.evaluate(selector => {
    const file = document.querySelector(selector)!;
    file.classList.add('going');
    setTimeout(() => file.classList.add('done'), 1500);
  }, `${SPLIT} [data-on="${platform}"] [data-file]`);

/** Has the command typed and run by itself. */
export const run = (page: Page) =>
  page.evaluate(
    ([selector, command]) => {
      const screen = document.querySelector(selector)!;
      let typed = 0;
      const typing = setInterval(() => {
        typed += 3;
        screen.textContent = `$ ${command.slice(0, typed)}`;
        if (typed < command.length) return;
        clearInterval(typing);
        setTimeout(() => screen.append('\n\nStatus: Downloaded newer image'), 350);
      }, 25);
    },
    [`${SPLIT} pre`, COMMAND] as const
  );
