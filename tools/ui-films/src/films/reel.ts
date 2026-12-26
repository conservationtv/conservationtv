import type { Area } from '../film.ts';
import { CAMERAS, deckPart, onlyOnDeck, openCamera, PICTURE_LAYER, PRESETS } from '../cameras.ts';
import { starting, STEP } from '../get-started.ts';
import { connects, keepLogos, keepSpinner, offerServices, waits } from '../services.ts';
import { outputsOf, serveOutputs } from '../studio-outputs.ts';
import { marked, SELECT } from '../studio-parts.ts';
import { banner, desk, showsOf, STREAMS, takes } from '../studio-shows.ts';
import { answer, MADE, madeId, reread } from '../studio-world.ts';

// Several interactions in one go, for a reel (films/reels/): what one does is still so in the next, as it would be for
// whoever was doing them.

const PAD = '[aria-label^="Joystick"]';
const slot = (n: number) => `[aria-label^="Slot ${n}:"]`;
const press = { across: 0.8, down: 0.72 };
const go = (name: string) => `[aria-label="Go to ${name}"]`;

interface Connected {
  kind: string;
  name: string;
  externalLogin: string | null;
}

export const area: Area = {
  films: {
    /** A camera zoomed in on a box, panned with the stick, and sent to a saved position. */
    'reel-camera': {
      app: 'studio',
      covers: ['camera-box-zoom', 'camera-joystick', 'preset-go'],
      viewport: { width: 980, height: 960 },
      start: [560, 330],
      staging: { parts: (['picture', 'hint', 'stick', 'presets'] as const).map(name => ({ at: deckPart(name) })) },
      open: async page => {
        await openCamera(page, CAMERAS.badger, { presets: { [CAMERAS.badger]: PRESETS } });
        await page.locator('[aria-label="What a press on the picture does"] [aria-label="Box"]').click();
        await page.mouse.move(5, 5);
        await page.waitForTimeout(400);
        await onlyOnDeck(page, ['picture', 'hint', 'stick', 'presets']);
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(PICTURE_LAYER, 0.5, 0.22), 0.6);
        await stage.hold(0.1);
        await stage.down();
        await stage.hold(0.08);
        await stage.move(await stage.at(PICTURE_LAYER, 0.87, 0.67), 0.9);
        await stage.hold(0.2);
        await stage.up();
        await stage.hold(1.5);
        await stage.move(await stage.at(PAD), 0.7);
        await stage.hold(0.1);
        await stage.grab();
        await stage.hold(0.08);
        await stage.move(await stage.at(PAD, 0.8, 0.42), 0.5);
        await stage.hold(1);
        await stage.up();
        await stage.hold(0.3);
        await stage.click(go('pond'), { across: 0.75, down: 0.7, seconds: 0.7 });
        await stage.hold(2.6);
      }
    },
    /** Twitch, YouTube and Instagram connected, a button each: the app has no button yet for the last two. */
    'reel-channels': starting({
      covers: ['getstarted-connect-twitch'],
      step: 'channels',
      world: async page => {
        const own = await serveOutputs(page);
        own.channels = [];
        // Twitch is somewhere else: the page stays where it is while the film leaves for it.
        own.world.on('POST', /^\/channels\/twitch\/authorize$/u, () => ({ url: `${page.url()}#twitch` }));
        return own.world;
      },
      names: { twitch: [`${STEP} button`, 'Connect Twitch'] },
      parts: [marked('twitch'), '[data-service]', `${STEP} [data-slot="item"]`],
      without: [`${STEP} > div:nth-child(2) > :last-child`],
      viewport: { width: 520, height: 640 },
      start: [330, 200],
      arrange: async page => {
        await keepLogos(page);
        await offerServices(page);
      },
      play: async stage => {
        const { page } = stage;
        const own = outputsOf(page);
        const connected = async (channel: Connected) => {
          own.channels = [
            ...own.channels,
            { id: madeId(9 + own.channels.length), externalId: null, createdAt: MADE, ...channel }
          ];
          await reread(page, 'channels');
        };
        await stage.hold(0.4);
        await stage.click(marked('twitch'), { across: 0.8, down: 0.75, seconds: 0.6 });
        await stage.hold(0.3);
        await keepSpinner(page);
        await stage.hold(0.3);
        await answer(page);
        await stage.hold(0.1);
        await connected({ kind: 'twitch', name: 'simulosanctuary', externalLogin: 'simulosanctuary' });
        await stage.hold(0.6);
        for (const service of ['YouTube', 'Instagram'] as const) {
          await stage.click(connects(service), { across: 0.8, down: 0.75, seconds: 0.5 });
          await waits(page, service, true);
          await stage.hold(0.6);
          await waits(page, service, false);
          await connected({ kind: 'rtmp', name: service, externalLogin: null });
          await stage.hold(0.6);
        }
        await stage.hold(0.8);
      }
    }),
    /** A show given two more cameras, two of them swapped, a caption put on, and then a phone taking it over. */
    'reel-show': desk({
      covers: ['layout-switch', 'layout-slot-drag', 'layer-toggle', 'live-source-prompt'],
      controls: ['layers', 'layout', 'map', 'prompt'],
      width: 440,
      tall: 900,
      gone: ['div:has(> [data-vignette-stack]) > button'],
      start: [770, 420],
      parts: [{ at: '.lineup-ghost' }],
      before: shows => {
        const { show, live } = shows;
        show.lineup = show.lineup.slice(0, 4);
        show.layers = [];
        banner(shows);
        show.layers[0].enabled = false;
        show.slots = 2;
        live.delete(STREAMS.phone);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('aside [aria-label="Layout"]', { ...press, seconds: 0.6 });
        await stage.hold(0.4);
        const four = `${SELECT} [data-slot="select-item"]:has-text("4 cam")`;
        await stage.click(four, { across: 0.6, down: 0.6, seconds: 0.5 });
        await takes(stage, 0.15);
        await stage.hold(1);
        await stage.move(await stage.at(slot(1), 0.6, 0.6), 0.6);
        await stage.hold(0.1);
        await stage.grab();
        await stage.hold(0.1);
        await stage.move(await stage.at(slot(4), 0.5, 0.55), 0.8);
        await stage.hold(0.2);
        await stage.up();
        await takes(stage, 0.15);
        await stage.hold(1);
        await stage.click('[aria-label="Show Feeding time"]', { across: 0.7, down: 0.7, seconds: 0.7 });
        await takes(stage, 0.15);
        await stage.hold(2.5);
        showsOf(stage.page).live.add(STREAMS.phone);
        await reread(stage.page, 'streams');
        await stage.hold(0.6);
        const over = 'aside [data-slot="item"] button:text-is("Take over")';
        await stage.click(over, { across: 0.8, down: 0.75, seconds: 0.7 });
        await takes(stage, 0.2);
        await stage.hold(3);
      }
    })
  }
};
