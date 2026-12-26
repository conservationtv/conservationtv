# UI films

The studio's, the desktop agent's and the simulator's interactions, redrawn as vector films for guides and marketing: as
accurate as a screen recording, but sharp at any size, and free to reframe, slow down and restyle.

[interactions/README.md](interactions/README.md) lists every interaction that could be filmed, and which are.

## How it works

1. **Record** (`src/`). Playwright runs the real app on made-up data and moves it on by hand, a sixtieth of a second at a
   time, so each frame is exact however slow the machine is. For each it keeps the app's layout: every box, word and
   drawing, with its colours, and how it is moved, blurred or cut just then. That goes to `out/<film>-<theme>/`.
2. **Draw** (`films/`). fframes draws those layouts as shapes and text, on a stage or on nothing, at any size and speed.
3. **Compare** (`scripts/compare.py`). Measures drawn frames against pictures of the real app.

A film is a script in `src/films/`, and nothing else: when the app changes, record it again.

## Commands

```sh
pnpm record new-menu --theme dark         # or none, for every film in both themes
pnpm record --list                        # the films, and the interactions still to be filmed
cd films && FFMPEG_MTUNE= cargo build --release && cd ..
scripts/sheet.sh new-menu dark 40f,90f    # a few frames on flat green, to check that nothing is left behind them
scripts/sheet.sh new-menu dark 40f,90f stage   # the same on its stage
scripts/look.sh out/f/look.png dark new-menu slot-drag   # four moments of each of several films
scripts/render.sh new-menu dark           # isolated on a 16:9 stage, with a pointer
scripts/render.sh new-menu dark clear     # the same on a transparent background: a 4K ProRes 4444 .mov
JOBS=4 FILMS=/somewhere scripts/all.sh clear   # every film recorded, both themes
scripts/checker.sh new-menu               # both themes of a clear film on a checkerboard, to look at
pnpm record new-menu --check && python3 scripts/compare.py new-menu-dark   # how far it is from the real app
python3 scripts/clear.py new-menu-dark    # how far a clear film is from lossless, laid over colours
```

`films/target/release/films render` also takes `--speed 0.5` for half speed, and `--scale 2` for 4K.

For a video where the names should explain themselves, `pnpm record:plain <film…>` records with plain ones: "Camera 1" for
"Hedgehog wide", "Main stream" for "Night watch — OBS". [src/plain-names.ts](src/plain-names.ts) lists them all. The take
replaces the one with the usual names, and a server already up on the port keeps the names it was started with.

## Many films in one

A reel puts pieces of many films on one timeline, under one pointer that goes from each to the next. In `films/`,
`python3 reels/sizzle.py` writes `reels/sizzle.json`, and `target/release/films render --reel reels/sizzle.json -o
sizzle.mp4` draws it; `--draft` takes seconds. Each piece says which film and what of it, where it is and when, and which
moment of the film is on at which moment of the reel, so any of it can be moved, retimed or cut without recording again.
Its films are recorded with plain names, in light. On a white background, surfaces as good as white are given an edge.
The same script writes `reels/sizzle-subtitled.json`, which has the narration written along the bottom, and the narration's
times as `reels/sizzle.srt`. It needs Pillow, to measure the words.

Where one interaction should lead to the next, record them as one film (`src/films/reel.ts`), so nothing done is undone.

## Writing a film

Each file of `src/films/` exports an `area`: its films by name, and `leftOut`, the entries of
[interactions.json](interactions/interactions.json) no film can show, each with why. A film says:

- `covers`: the entries it shows. One film may show several that belong together, and an entry that is the same
  interaction as another's is covered by that one's film.
- `staging.parts`: selectors for what is shown; everything else is left out. **Only the control used, its label and what
  visibly changes**, never the page, card or dialog around them, unless that is what opens or is filled in. Words should
  come out at least 2.2 times their size at 1080p. The transparent film is the one that matters, and it has no
  backgrounds: those of pages, cards, sections and dialogs in a part are taken out, and only controls, menus, tooltips and
  pictures keep theirs. What a dialog opens over fades as it comes.
- `staging.without`: what is taken out of the page before the film starts, so that the rest closes up: the rows between a
  switch and the picture it changes, say. A narrower `viewport` also brings things closer together.
- On the stage, `as: 'card'` lifts a part with a background of its own off the ground, `as: 'over'` one that opens over
  others, and `as: 'page'` shows a whole small window without its backgrounds. `sheet: 18` (with `sheetAll: true` where more arrives than there was at the start) puts a panel that far around
  parts that have none.
- `open`: brings its app to the state it starts from (`openStudio` and the like), answering what the made-up API doesn't.
- `play`: what happens. `stage.click`, `move`, `press`, `grab`, `type`, `scroll` and `hold` take film time; nothing on
  the page moves between them. Start with a short hold, end on the result held for a second, and aim for 3 to 8 seconds.
  Press buttons clear of their words (`{ across: 0.8, down: 0.75 }`). The camera shows everywhere the parts go; for a
  closer look at something small, `stage.look(selector)`, once or twice at most.

Two apps side by side are two windows of one page: `openBeside` and `openWindow` (`src/beside.ts`) open them, a part says
which it is `in`, and `inside('app', …)` finds something in one. `src/films/cross-sign-in.ts` is an example.
Where the studio opens as in any other film, `windowBeside` puts the other app's window over its page, so far from what the
film shows there: `src/films/cross-connector.ts`, `src/films/cross-simulator.ts`.

Use names of the kind the made-up world has, never real people's, addresses or keys. Films without a pointer (`noPointer`) are those
where nobody does anything. A picture the app needs a camera for is a stand-in.

A page that draws in its own time, as the simulator does a scan in WebGL, sets `filmDraw`, which each frame waits for
(`watchScans` in `src/simulator.ts`). The scan is made up too, in `src/scan.ts`. On a Mac it is drawn on the GPU, at
about 17 frames a second; without one, a frame takes seconds.

Needs Rust 1.98 (rustup), and fframes' system libraries. On Ubuntu: `sudo apt-get install -y yasm nasm libx264-dev libx265-dev
libopus-dev libclang-dev clang ninja-build libvpx-dev libasound2-dev pkg-config`. The empty `FFMPEG_MTUNE` builds FFmpeg
from source, as its prebuilt copy doesn't link with Ubuntu 26.04's x264.

On a Mac, with Xcode's command line tools: `brew install nasm yasm x264 x265 opus libvpx ninja pkgconf ffmpeg imagemagick uv`,
and `pnpm exec playwright install chromium`. The same build command takes 3 minutes on an M4. The Python
scripts want NumPy and Pillow: `uv run --with numpy --with pillow python scripts/compare.py new-menu-dark`. Films drawn in 4K
ProRes take 100 MB for 5 seconds, so give them and `films/target` (3 GB) a disk with room: `films/target` can be a link to a
folder on it, and `FILMS` says where the films go.

The studio is recorded from its production build, so build that first, and again when it changes:
`pnpm --filter @conservationtv/web exec react-router build`.

## Limits

- Pictures from cameras are stand-ins: they need real footage.
- Monospaced text is Liberation Mono. On a Mac the apps use the system's own.
- Menus and lists the system draws (native selects, app menus) aren't in the page, so each needs drawing by hand.
