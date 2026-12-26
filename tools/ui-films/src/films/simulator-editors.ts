import type { Area, Film } from '../film.ts';
import { openSimulator, type World } from '../simulator.ts';
import type { Stage, Staging } from '../stage.ts';

// The simulator's two dialogs, opened from a camera's card: what camera it is, and its video.

const DIALOG = '[data-slot="dialog-content"]';
/** The card, for as long as no dialog is over it. */
const CARD = `body:not(:has(${DIALOG})) section.bg-card:not(section ~ section)`;
const CARD_AND_DIALOG: Staging['parts'] = [
  { at: CARD, as: 'card' },
  { at: DIALOG, as: 'card' }
];
const FORM = `${DIALOG} nav + div`;
const SPECS = `${FORM} > dl`;
const FOLDED = `${DIALOG} [data-slot="collapsible"]`;
const TRIGGER = `${FOLDED} [data-slot="collapsible-trigger"]`;
const FIELDS = `${DIALOG} [data-slot="collapsible-content"] > div`;
/** A camera's card without what is under Advanced. */
const DETAILS = 'section.bg-card [data-slot="collapsible"]';
/** One group of the model's figures and the specs they change. */
const figures = (...groups: number[]): Partial<Staging> => ({
  parts: [{ at: SPECS }, ...groups.map(n => ({ at: `${FIELDS} > section:nth-of-type(${n})` }))],
  without: [
    TRIGGER,
    `${FIELDS} > div`,
    ...[1, 2, 3, 4, 5, 6].filter(n => !groups.includes(n)).map(n => `${FIELDS} > section:nth-of-type(${n})`)
  ],
  sheet: 18
});
/** The line of the card that opens an editor, and that editor. */
const opens = (line: number): Partial<Staging> => ({
  parts: [
    { at: `${CARD} [data-slot="collapsible-content"] div:has(> h3):first-child > div:nth-of-type(${line})` },
    { at: DIALOG, as: 'card' }
  ]
});
const button = (name: string) => `${DIALOG} button:has-text("${name}")`;
const SAVE = `${DIALOG} [data-slot="dialog-footer"] button:text-is("Save")`;
const field = (label: string) => `${DIALOG} label:has-text("${label}") input`;
const LOW = { across: 0.85, down: 0.78 };

const settle = ({ page }: Stage) => page.waitForTimeout(120);

interface Editor extends Pick<Film, 'covers' | 'play'> {
  /** Whether the film begins with the dialog open, or the card it is opened from. */
  opened?: 'model' | 'video';
  /** Unfolds Customise, or Advanced. A camera with values of its own opens with it so. */
  unfolded?: boolean;
  world?: World;
  height?: number;
  start?: Film['start'];
  staging?: Partial<Staging>;
}

/** Most films differ only in these, so each has the value most of them want. */
const film = ({
  covers,
  play,
  opened,
  unfolded,
  world = {},
  height = 720,
  start = [480, 520],
  staging
}: Editor): Film => ({
  covers,
  app: 'simulator',
  viewport: { width: 760, height },
  start,
  staging: { parts: opened ? [{ at: DIALOG, as: 'card' }] : CARD_AND_DIALOG, nudge: [3, 8], ...staging },
  open: async page => {
    await openSimulator(page, world);
    await page.locator('[data-slot="collapsible-trigger"]').first().click();
    if (opened) {
      await page
        .locator('section.bg-card button:has-text("Edit…")')
        .nth(opened === 'model' ? 0 : 1)
        .click();
      await page.locator(DIALOG).waitFor();
      // Not the first field, which a dialog gives the focus to.
      await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    }
    if (unfolded) await page.locator(`${DIALOG} [data-slot="collapsible-trigger"][aria-expanded="false"]`).click();
    await page.waitForTimeout(400);
  },
  play
});

/** Selects what a field says and types over it. */
async function retype(stage: Stage, label: string, text: string, seconds = 0.6) {
  await stage.click(field(label), { across: 0.7, down: 0.7, seconds });
  await stage.hold(0.15);
  await stage.page.locator(field(label)).selectText();
  await stage.hold(0.25);
  await stage.type(text, 0.11);
}

export const area: Area = {
  films: {
    'camera-editor-open': film({
      covers: ['sim-camera-editor-open'],
      height: 500,
      start: [480, 460],
      staging: opens(1),
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('section.bg-card button:has-text("Edit…") >> nth=0', LOW);
        await stage.hold(0.1);
        await settle(stage);
        await stage.hold(2);
      }
    }),
    'camera-editor-model': film({
      covers: ['sim-choose-model'],
      opened: 'model',
      staging: { parts: [{ at: `${DIALOG} nav` }, { at: FORM }], without: [FOLDED], sheet: 18 },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(button('Outdoor PTZ'), LOW);
        await stage.hold(0.05);
        await settle(stage);
        await stage.hold(1.2);
        await stage.click(button('Fixed camera'), { ...LOW, seconds: 0.5 });
        await stage.hold(0.05);
        await settle(stage);
        await stage.hold(1.4);
      }
    }),
    'camera-editor-customise': film({
      covers: ['sim-customise-open'],
      opened: 'model',
      staging: {
        parts: [{ at: FOLDED }],
        without: [3, 4, 5, 6].map(n => `${FIELDS} > section:nth-of-type(${n})`),
        sheet: 18
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${DIALOG} [data-slot="collapsible-trigger"]`, { across: 0.1, down: 0.75 });
        await stage.hold(2);
      }
    }),
    'camera-editor-scope': film({
      covers: ['sim-edit-scope'],
      opened: 'model',
      unfolded: true,
      staging: { parts: [{ at: `${FIELDS} > div` }], sheet: 18 },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${DIALOG} [aria-label="What to change"] >> text="This camera"`, LOW);
        await stage.hold(0.05);
        await settle(stage);
        await stage.hold(1.5);
        await stage.click(`${DIALOG} [aria-label="What to change"] >> text="Model"`, { ...LOW, seconds: 0.4 });
        await stage.hold(0.05);
        await settle(stage);
        await stage.hold(1.2);
      }
    }),
    'camera-editor-number': film({
      covers: ['sim-edit-model-number'],
      opened: 'model',
      world: { modelId: 'outdoor-ptz', own: {} },
      staging: figures(2),
      play: async stage => {
        await stage.hold(0.4);
        await retype(stage, 'Widest view', '48');
        await stage.hold(0.6);
        await stage.click(field('Narrowest view'), { across: 0.7, down: 0.7, seconds: 0.4 });
        await stage.hold(1.2);
      }
    }),
    'camera-editor-switches': film({
      covers: ['sim-model-toggles'],
      opened: 'model',
      world: { modelId: 'outdoor-ptz', own: {} },
      staging: figures(1, 2, 3),
      play: async stage => {
        const toggle = (label: string) => `${DIALOG} label:has-text("${label}") [data-slot="switch"]`;
        await stage.hold(0.4);
        await stage.click(toggle('Use the scene'), { across: 0.7, down: 0.75 });
        await stage.hold(1);
        await stage.click(toggle('Pans, tilts and zooms'), { across: 0.7, down: 0.75, seconds: 0.5 });
        await stage.hold(1.8);
      }
    }),
    'camera-editor-save': film({
      covers: ['sim-model-save'],
      opened: 'model',
      height: 480,
      staging: { parts: CARD_AND_DIALOG, without: [DETAILS, FOLDED] },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(button('Outdoor PTZ'), LOW);
        await stage.hold(0.05);
        await settle(stage);
        await stage.hold(0.6);
        await stage.click(SAVE, { ...LOW, seconds: 0.8 });
        await stage.hold(0.7);
        await settle(stage);
        await stage.hold(1);
        await settle(stage);
        await stage.hold(1.2);
      }
    }),
    'camera-editor-error': film({
      covers: ['sim-model-error'],
      opened: 'model',
      world: { modelId: 'outdoor-ptz', own: {} },
      height: 480,
      staging: { without: [...figures(2).without!.slice(1), `${DIALOG} nav`, `${FORM} > div:first-child`, SPECS] },
      play: async stage => {
        await stage.hold(0.4);
        await retype(stage, 'Widest view', 'wide');
        await stage.hold(0.3);
        // Folded, to show that saving unfolds it.
        await stage.click(`${DIALOG} [data-slot="collapsible-trigger"]`, { across: 0.1, down: 0.75 });
        await stage.hold(0.4);
        await stage.click(SAVE, { ...LOW, seconds: 0.7 });
        await stage.hold(0.6);
        await stage.hold(1.8);
      }
    }),
    'camera-editor-remove': film({
      covers: ['sim-model-remove'],
      opened: 'model',
      unfolded: true,
      height: 500,
      staging: {
        parts: [
          { at: `${DIALOG} nav` },
          { at: FORM },
          { at: `${DIALOG} [data-slot="dialog-footer"] > div:first-child` }
        ],
        without: [FOLDED],
        sheet: 18
      },
      world: {
        modelId: 'hide',
        models: [
          { id: 'default', cameras: 1 },
          { id: 'outdoor-ptz', userFile: true },
          { id: 'mini-ptz-close-focus' },
          { id: 'fixed' },
          {
            id: 'hide',
            builtIn: false,
            userFile: true,
            cameras: 1,
            model: { name: 'Hide window PTZ', description: 'A slow, quiet PTZ for behind the glass of a hide.' }
          }
        ]
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(button('Delete model'), LOW);
        await stage.hold(0.05);
        await settle(stage);
        await stage.hold(1.3);
        await stage.click(button('Outdoor PTZ'), { ...LOW, seconds: 0.6 });
        await stage.hold(0.05);
        await settle(stage);
        await stage.hold(0.6);
        await stage.click(button('Revert to original'), { ...LOW, seconds: 0.6 });
        await stage.hold(0.05);
        await settle(stage);
        await stage.hold(1.4);
      }
    }),
    'camera-editor-match': film({
      covers: ['sim-match-model'],
      opened: 'model',
      height: 440,
      staging: {
        ...figures(2),
        parts: [...figures(2).parts!, { at: `${DIALOG} [data-slot="dialog-footer"] > div:first-child` }]
      },
      world: {
        modelId: 'outdoor-ptz',
        own: {
          lens: {
            wide_fov_degrees: 48,
            tele_fov_degrees: 1.6,
            min_focus_m: 1,
            max_focus_m: 1000,
            defocus_scale: 22
          }
        }
      },
      play: async stage => {
        await stage.hold(0.8);
        await stage.click(button('Match the model'), LOW);
        await stage.hold(1.8);
      }
    }),
    'video-editor-open': film({
      covers: ['sim-video-editor-open'],
      height: 500,
      start: [480, 460],
      staging: opens(2),
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('section.bg-card button:has-text("Edit…") >> nth=1', LOW);
        await stage.hold(0.1);
        await settle(stage);
        await stage.hold(2);
      }
    }),
    'video-editor-size': film({
      covers: ['sim-video-size'],
      opened: 'video',
      height: 440,
      staging: { parts: CARD_AND_DIALOG, without: [DETAILS, FOLDED] },
      play: async stage => {
        await stage.hold(0.4);
        await retype(stage, 'Width', '1920');
        await retype(stage, 'Height', '1080', 0.4);
        await stage.hold(0.3);
        await stage.click(SAVE, LOW);
        await stage.hold(0.7);
        await settle(stage);
        await stage.hold(1);
        await settle(stage);
        await stage.hold(1.2);
      }
    }),
    'video-editor-error': film({
      covers: ['sim-video-error'],
      opened: 'video',
      height: 440,
      staging: { without: [FOLDED] },
      play: async stage => {
        await stage.hold(0.4);
        await retype(stage, 'Width', '19.5');
        await stage.hold(0.3);
        await stage.click(SAVE, LOW);
        await stage.hold(2);
      }
    }),
    'video-editor-quality': film({
      covers: ['sim-video-quality'],
      opened: 'video',
      unfolded: true,
      staging: { parts: [{ at: `${DIALOG} div:has(> [aria-label="Rendering quality"])` }], sheet: 18 },
      play: async stage => {
        const quality = (name: string) => `${DIALOG} [aria-label="Rendering quality"] >> text="${name}"`;
        await stage.hold(0.4);
        await stage.click(quality('High'), LOW);
        await stage.hold(1.2);
        await stage.click(quality('Performance'), { ...LOW, seconds: 0.5 });
        await stage.hold(1.4);
      }
    }),
    'video-editor-figures': film({
      covers: ['sim-render-stats'],
      opened: 'video',
      unfolded: true,
      staging: { parts: [{ at: `${DIALOG} p.tabular-nums` }], sheet: 18, noPointer: true },
      play: async stage => {
        for (let i = 0; i < 10; i++) {
          await stage.hold(0.5);
          await settle(stage);
        }
      }
    }),
    'video-editor-profiles': film({
      covers: ['sim-stream-profiles'],
      opened: 'video',
      unfolded: true,
      staging: {
        parts: [{ at: `${FIELDS} > section:last-child` }],
        without: [`${FIELDS} > section:first-child`, `${FIELDS} > section > p`],
        sheet: 18
      },
      play: async stage => {
        const add = button('Add profile');
        await stage.page.locator(add).scrollIntoViewIfNeeded();
        await stage.hold(0.5);
        await stage.click(add, LOW);
        await stage.page.locator(add).scrollIntoViewIfNeeded();
        await stage.hold(0.4);
        await stage.click(`${DIALOG} [aria-label="Profile name"] >> nth=-1`, { across: 0.7, down: 0.7 });
        await stage.hold(0.2);
        await stage.type('wall', 0.11);
        await stage.hold(0.6);
        await stage.click(`${DIALOG} [aria-label="Remove profile"] >> nth=1`, { across: 0.65, down: 0.7 });
        await stage.hold(1.5);
      }
    })
  }
};
