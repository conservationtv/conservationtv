# Shows: state, order and takeover

> How streams are delivered, published and read, going live, health and what an output can reach are being
> redesigned: see [TEMP-signal-plan.md](TEMP-signal-plan.md). This document keeps only what a show is.

A show is controlled by a few attributes in the database. One pure function turns them, with the current state of the
organisation's streams, into the plain state the broadcast (packages/shows) is composed from. vignette is how the scene
is built, never where state lives. Nobody hands the show's object state: callers only tell it to look again.

```
 database (intent)                 resolve (pure)                  show object (cache + fan-out)
┌──────────────────────────┐      ┌───────────────────────┐       ┌──────────────────────────────┐
│ show: slots, mix,        │      │ lineup, positions,    │       │ compose; if that changed:    │
│   takeover               │─────▶│ cards, takeover,      │──────▶│ keep the bootstrap, and      │
│ show_stream: rank, audio │      │ what is placed        │       │ send it to every follower    │
│ stream, camera, exposure │      └───────────────────────┘       └──────────────────────────────┘
│ subject_state (health)   │                 ▲
└──────────────────────────┘        sync(): a poke, never a payload
```

## Decisions

| Question                                  | Decision                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Where state lives                         | The database. The object's copy is a cache, rebuilt from the database whenever it is missing or poked. |
| What is in the lineup                     | What its operators put there: add a stream (at the end) or take it out. Nothing else changes it.       |
| A new cam                                 | Joins at the end once enabled and delivered, so it never disrupts what is on screen. Swap it in.       |
| A cam locked                              | Skipped, keeping its place: the rest move up, and it comes back to its place once unlocked.            |
| A cam disabled or not delivered           | Stays where it was put, on its offline card, until someone takes it out.                               |
| Someone goes live (a pushed stream)       | Offered to add while it is published, never on air by itself. Stays until taken out, like a camera.    |
| A cam deleted                             | Leaves the lineup; the rest move up.                                                                   |
| Fewer cams than slots                     | The layout keeps its shape; the spare slots show the empty card.                                       |
| A cam never given audio settings          | Standard volume (0 dB), not muted.                                                                     |
| Short codes                               | `stream.code`, at most 4 characters, unique in the organisation.                                       |
| A cam an output cannot reach              | Keeps its slot and shows its card on that output; the show's controls warn, naming the output.         |
| Who operates a show                       | Any member: slots, order, audio, takeover. Naming and deleting stay with administrators.               |
| What delivers a stream                    | Not the show's business. Each reader resolves its own delivery.                                        |
| Takeover                                  | A mode of the show, not slot one. The grid's state is untouched, and not placed while it is live.      |
| A takeover that drops                     | Holds on its card until someone ends it.                                                               |
| Sizes                                     | No named renditions. Readers say what size they need; a delivery gives the closest it has.             |
| A stream with no source                   | Pushed: its deliveries are plumbing the API makes when someone publishes it, and keeps.                |
| Who goes live                             | Holders of `streamPublisher`: administrators, and members one lets. It also reads and replaces keys.   |
| What is drawn over the grid               | The grid is the show's base; layers stack over it, each a vignette stream, in an order members set.    |
| Frames                                    | Drawn inside the grid, between cameras and names: a default per layout, or none, or the show's own.    |
| Orientations                              | A show is landscape (1920×1080) or portrait (1080×1920), chosen when it is made and never changed.     |
| Vertical and landscape at once            | Two shows, each with its own lineup: one show's composition is one orientation.                        |
| Layouts                                   | Fixed presets per orientation in packages/shows. No layouts drawn by members.                          |
| A camera in a slot of another orientation | Centre-cropped, as in every slot (`fit="cover"`). No focus point yet.                                  |

## Data

| Table             | Columns added                                                                                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stream`          | `code` (text, nullable, 1–4 of `A-Z0-9`, unique per organisation)                                                                                                                                                     |
| `show`            | `orientation` (`landscape`, `portrait`; default `landscape`; immutable), `slots` (0–6, default 6), `volume_db` (default 0), `muted` (default false), `takeover_stream_id` (nullable), `takeover_live` (default false) |
| `show_stream`     | new: `show_id`, `stream_id` (primary key together), `organisation_id`, `rank` (nullable), `volume_db`, `muted`, `sync_offset_ms`, `audio_stream_id`                                                                   |
| `output`          | `input_gateway_id` (text, nullable): read every stream from this gateway; null chooses per stream                                                                                                                     |
| `stream_key`      | new: `stream_id` (primary key), `organisation_id`, `key` (encrypted), `key_sha256`, `created_at`: a pushed stream's encoder key                                                                                       |
| `personal_stream` | new: `organisation_id`, `user_id`, `device` (`phone`, `computer`) (primary key together), `stream_id` (unique), `created_at`                                                                                          |
| `show_layer`      | new: `id`, `organisation_id`, `show_id`, `position`, `enabled`, `name`, `composition` + `params`, or `url`, `created_at`: one over the grid                                                                           |
| `show_frame`      | new: `id`, `organisation_id`, `show_id`, `slots` (2–6, unique per show), `hash` (nullable), `created_at`: a layout's frame, where not the default                                                                     |

- `show_stream` is one stream's membership of one show. It is made the first time something needs it, and is gone with
  its show or its stream. Its audio columns outlive the stream's time on screen.
- `takeover_live` is false whenever `takeover_stream_id` is null (a check constraint).
- `takeover_stream_id` and `audio_stream_id` are composite foreign keys to the organisation's streams, so deleting a
  stream clears them first (src/services/streams.ts): `on delete set null` would clear `organisation_id` too.
- Members read all of it. Members also write a show's operating columns and `show_stream`; administrators alone
  create, name and delete shows. Umbrella grants columns to the application role, not to a principal, so `show`'s
  one update action (`operate`) is the members', `name` is immutable to every request session, and a rename is
  trusted code that first asks umbrella whether the caller may `create` the organisation's shows.
- `output.input_gateway_id` is read by `organisations.streams.connect`, and set by `organisations.outputs.create` and
  `update` (version 2), which refuse a gateway that is neither built in nor the organisation's (`invalid_reference`).
  A gateway an output reads from cannot be deleted (`in_use`), as one an exposure or a preview uses.
- `stream_key` is readable and writable by `streamPublisher` alone (a role of its own, included in
  `organisationAdmin`, and granted on its own by an administrator: `organisations.members.grantPublisher`), never by
  members or any device; its `key` is sealed at rest (`stream.key`). Agents are told
  `key_sha256` alone. Gone with its stream.
- `personal_stream` is the stream a member goes live on from a kind of device. Members read it; only trusted code
  writes it, once the member may publish. Gone with its stream or the membership: the stream stays. It makes the
  stream that member's to publish and to hold the key of (see [Stream keys](TEMP-signal-plan.md)).

## The lineup

The **lineup** is the streams the show's operators put in it, in order. The show's controls **add** a stream (at the
end) and **take one out**; `rank` orders it, and a stream with no rank is not in it. Positions are never stored:
position _n_ is the *n*th stream by rank that is not skipped, and the first `slots` of them are on screen.

- **Skipped:** a stream whose camera is locked keeps its place but has no position (`absence: locked`): the rest move
  up, and it comes back to its place once unlocked.
- Anything else stays where it was put, showing its offline card while it has nothing to show: a camera that is
  disabled or not delivered, a phone that stopped going live. Only taking it out moves it.
- **Can be added** (`addable`): any camera stream out of the lineup (but a locked one), and a pushed stream (no camera:
  a phone or a PC going live, OBS) while someone publishes it, as its deliveries' health says: an exposure of it
  `active` and fresh, which is while its relay announces it or its ingest path is ready, for a quarter of the window
  ([Health and stats without an agent](TEMP-signal-plan.md)). That takes about half a minute after it
  starts, and needs an agent covering the relay. A health transition pokes the show. A pushed stream is never added
  by itself, so it never goes on air by itself.

Every sync **normalises** before it resolves, in the same transaction, holding the show's row: a camera's stream new
to the show (no `show_stream` row at all) that is enabled and delivered is given the next rank after the greatest,
oldest first. That is all it does. A stream taken out keeps its `show_stream` row (its rank null, its mix kept), so a
camera taken out never rejoins by itself: nothing needs to remember that it was taken out.

A command names streams. Anything that speaks in positions (chat, a keyboard shortcut) is resolved to streams inside
the command's transaction, against the lineup as it is then. `swap(a, b)` exchanges two streams' ranks, wherever they
are: both on screen, or one off it, which is how a stream is brought on. `add(s)` ranks a stream after the last, so
it is on screen at once if a slot is free; `remove(s)` clears its rank, and the rest move up.

## Orientations

A show's `orientation` is its canvas: `landscape`, 1920×1080, or `portrait`, 1080×1920, for vertical video. It is chosen
when an administrator makes the show (`organisations.shows.create` v2; v1 makes a landscape one) and never changed:
`orientation` is immutable to every request session, as `name` is, so a show that should go out the other way up is another
show, with its own lineup, layouts, frames and layers. `organisations.shows.list` and `get` v3 say it; earlier versions
leave it out.

- **Everything over the show is its orientation.** The base is drawn at its canvas, and every layer is composed at the same
  one (`defineLayer`, from the show's `orientation`), so they stack exactly. A clock keeps to its corner, and a web page is
  laid out at 1080×1920.
- **Streams keep their own orientation.** A camera's stream is laid out as the 16:9 frame it is (`CtvStream`'s `size`), and
  each slot crops it to its own orientation, centred. A portrait slot of a landscape camera shows its middle.
- **Labels and cards scale by pixels.** They are sized for a 640×360 slot (2×2 units of a landscape canvas), and scale by
  whichever side of a slot is shorter for its orientation, so they fit either way.
- **An output is its show's orientation.** OBS's canvas is the programme's size (`output.width`, `height`), so an output
  following a show must be its orientation: given no size, `organisations.outputs.create` makes the programme the show's
  canvas (1080×1920 for a portrait show), and a size of the other orientation, or a change to follow a show of the other
  orientation without the size, is refused (`invalid_request`, saying which orientation). An output following no show, or under
  `external` control, is any size.
- **Sizes read are by what is drawn.** The agent's drawn sizes are in canvas pixels, whatever the orientation, so a
  1080×640 band reads the rendition that covers it (the 720 rung), as a landscape slot does.

## Layouts

`packages/shows` has one table per orientation: for each slot count, a rectangle per position on a 6×6 grid of the canvas (a
unit is 320×180 of a landscape canvas, 180×320 of a portrait one). Video fills its slot, centred and cropped
(`fit="cover"`). The studio draws its layout picker from the same table, for the show's orientation.

### Landscape

Position 1 is always the largest.

```
 1            2            3            4            5            6
┌─────────┐  ┌────┬────┐  ┌────┬────┐  ┌────┬────┐  ┌──┬──────┐  ┌──┬──────┐
│         │  │    │    │  │    │ 2  │  │ 1  │ 2  │  │3 │  1   │  │2 │      │
│    1    │  │ 1  │ 2  │  │ 1  ├────┤  ├────┼────┤  ├──┤──────┤  ├──┤  1   │
│         │  │    │    │  │    │ 3  │  │ 3  │ 4  │  │4 │  2   │  │3 │      │
└─────────┘  └────┴────┘  └────┴────┘  └────┴────┘  ├──┤      │  ├──┼──┬───┤
                                                    │5 │      │  │4 │5 │ 6 │
                                                    └──┴──────┘  └──┴──┴───┘
```

| Slots | Rectangles `[column, row, width, height]`, in position order            |
| ----- | ----------------------------------------------------------------------- |
| 1     | `[0,0,6,6]`                                                             |
| 2     | `[0,0,3,6]` `[3,0,3,6]`                                                 |
| 3     | `[0,0,3,6]` `[3,0,3,3]` `[3,3,3,3]`                                     |
| 4     | `[0,0,3,3]` `[3,0,3,3]` `[0,3,3,3]` `[3,3,3,3]`                         |
| 5     | `[2,0,4,3]` `[2,3,4,3]` `[0,0,2,2]` `[0,2,2,2]` `[0,4,2,2]`             |
| 6     | `[2,0,4,4]` `[0,0,2,2]` `[0,2,2,2]` `[0,4,2,2]` `[2,4,2,2]` `[4,4,2,2]` |

### Portrait

Position 1 is at the top, and is the largest but in three, where the slots are equal bands, each close to 16:9
(1080×640), so a landscape camera loses little to the crop. Elsewhere the slots below the hero are as close to 16:9 as
the canvas leaves them.

```
 1          2          3          4          5          6
┌──────┐  ┌──────┐  ┌──────┐  ┌──────┐  ┌──────┐  ┌──────┐
│      │  │      │  │  1   │  │      │  │      │  │      │
│      │  │  1   │  │      │  │  1   │  │  1   │  │  1   │
│  1   │  │      │  ├──────┤  │      │  │      │  ├───┬──┤
│      │  │      │  │  2   │  │      │  ├───┬──┤  │ 2 │3 │
│      │  ├──────┤  │      │  ├─┬──┬─┤  │ 2 │3 │  │   │  │
│      │  │  2   │  ├──────┤  │2│3 │4│  ├───┼──┤  ├─┬─┴┬─┤
│      │  │      │  │  3   │  │ │  │ │  │ 4 │5 │  │4│5 │6│
└──────┘  └──────┘  └──────┘  └─┴──┴─┘  └───┴──┘  └─┴──┴─┘
```

| Slots | Rectangles `[column, row, width, height]`, in position order            | Pixels                           |
| ----- | ----------------------------------------------------------------------- | -------------------------------- |
| 1     | `[0,0,6,6]`                                                             | 1080×1920                        |
| 2     | `[0,0,6,4]` `[0,4,6,2]`                                                 | 1080×1280, 1080×640              |
| 3     | `[0,0,6,2]` `[0,2,6,2]` `[0,4,6,2]`                                     | 1080×640 each                    |
| 4     | `[0,0,6,4]` `[0,4,2,2]` `[2,4,2,2]` `[4,4,2,2]`                         | 1080×1280, then 360×640          |
| 5     | `[0,0,6,4]` `[0,4,3,1]` `[3,4,3,1]` `[0,5,3,1]` `[3,5,3,1]`             | 1080×1280, then 540×320          |
| 6     | `[0,0,6,3]` `[0,3,3,2]` `[3,3,3,2]` `[0,5,2,1]` `[2,5,2,1]` `[4,5,2,1]` | 1080×960, 540×640 ×2, 360×320 ×3 |

## Frames

The grid draws a frame for each layout of two to six slots: a picture over the whole canvas, transparent where the
cameras show, over the cameras and their cards and under their names (packages/shows' `Broadcast`, item `frame`). A
single camera, an empty grid and a takeover have none.

- With a frame, every name moves down 16 pixels, below the bar along its slot's top (the bars are about 20 wide,
  centred on the slots' edges, in every layout).

- Each of those landscape layouts has a default, in packages/shows (`src/assets/frames/frame-N-cams.png`, 1920×1080,
  drawn to the layouts' rectangles), served with the show's bundle like any of its assets. A portrait layout has no
  default yet: its default is no frame (`organisations.shows.frames.list` says `default` with a null `url`) until one
  is drawn.
- A show can choose, per layout, no frame, or a picture of its own: `show_frame`, a row per layout that is not the
  default. `hash` is the picture's SHA-256 (hex), or null for none. Members read them; administrators choose them.
- A picture of a show's own is a PNG of its show's orientation, at most 4 MiB, checked before it is kept: 16:9 from 1280×720
  to 3840×2160 for a landscape show, 9:16 from 720×1280 to 2160×3840 for a portrait one. The request is checked
  against either orientation, and the picture against its show's once the show is read (`invalid_request` otherwise). It is stored in R2 by its hash under the organisation (`organisations/:id/show-frames/:hash.png`), so the
  same picture is kept once, and served under the show's bundle's assets (`/show/assets/custom/:organisationId/
:hash.png`, cached for good: its name is its content). A picture no layout of the organisation chooses any more is
  deleted from R2 once the choice that dropped it commits; failing to delete it is logged, not an error.
- The show's object composes the base with its frames (src/shows/host.tsx), and adds the show's own pictures to the
  base's asset manifest, by hash, as vignette names every asset (src/shows/frames.ts). Every target downloads the
  manifest's pictures before it is ready, and again when the manifest changes: a new picture is stored before the
  frame that draws it is applied, and the stream is not restarted (vignette's "Changing assets"). So an output never
  draws a frame it has not got, and choosing one is a poke, as any other change to the show.
- A layout's frame is drawn stretched over the canvas: one made for another size of canvas, or other rectangles, will
  not line up with the cameras.
- The studio's show page has a Frames section: each layout's cells, with its frame over them; administrators choose
  from a menu (the default, no frame, or upload a picture).

## The state a show is composed from

```ts
interface BroadcastStream {
  organisationId: string;
  streamId: string;
  name: string;
  code: string | null;
  /** What is under its video: shown whenever the video has no picture. */
  card: 'loading' | 'offline';
}

interface BroadcastState {
  /** The layout: 0 to 6. */
  slots: number;
  /** The lineup's first `slots` streams, in position order. Fewer leaves empty slots. */
  cameras: BroadcastStream[];
  /** The armed takeover source, and whether it is on air. */
  takeover: (BroadcastStream & { live: boolean }) | null;
  /** How each stream it places is mixed, by stream ID; and the show's own mix. */
  audio: Record<string, { volumeDb: number; muted: boolean; syncOffsetMs: number; from: string | null }>;
  mix: { volumeDb: number; muted: boolean };
}
```

`packages/shows` also says which streams a state places (`placedStreams(state)`): the takeover source while one is
armed, the grid's cameras unless a takeover is live, and each stream a scene places for its sound alone
([Audio](#audio)). Reads are authorised from that, so the composition and what an output may read cannot drift.

### Cards

Each slot stacks a card under its video, and the video is always placed. A stream's health chooses only which card is
there, so a late or wrong verdict can never hide a live picture, and a picture that returns covers its card at once.

- `loading`: the default. A stream that is healthy, starting, or not yet judged.
- `offline`: the stream's source is unreachable, or every delivery of it is failing or has stopped reporting. Each by
  its own state, as `organisations.status.get` judges a subject's own status (`streamOffline`, src/health/status.ts).
- An empty slot shows the empty card.

A takeover's card fills the canvas under a picture fitted whole, so it shows in the bars around a picture that is not
the canvas's shape: the cards are near-black for that.

Cards are composed from the show's own colour and text sources. A designed image can replace them later as an asset of
the bundle; none is generated here.

For this to work a target's video must be transparent while it has no picture.

### Swaps hold the old picture

Each slot's video, and the takeover's, is in a vignette `<Pending hold="previous">` boundary with no fallback (the card
under it is the fallback). When a slot's stream is replaced by one that has not drawn yet, as when a new cam is swapped
in, each target keeps the old picture over the new one until the new one has drawn, rather than showing the card
between them. Each target decides from its own medium: the browser stage when the player shows a picture
(`useSourceReady`), OBS when its media source has decoded a frame (vignette's default for an `ffmpeg_source`).

- A boundary belongs to its layer, so a slot's layers are named for its position (`slot-1`, its card and its label),
  and the takeover's is one layer whichever stream it is. A video is still named for its stream, and targets match a
  picture by its source, so streams that exchange slots keep playing; both have drawn, so nothing is held.
- A hold has no timeout. A stream judged `offline` is composed with `hold="none"`, so a swap to a stream that will not
  draw drops the old picture once its verdict arrives. One that is healthy but never draws on a target holds there.
- The held stream is still placed while it is held, sound included, so for that moment both streams are heard.
- The name across the top changes at once; only the picture is held.

### Audio

`show_stream` holds each stream's channel for a show (`volume_db`, `muted`, `sync_offset_ms`), and whose sound it
brings (`audio_stream_id`: null for its own). The state carries a channel for each stream it places, and the broadcast
composes them as vignette 3's audio channels:

- Each stream placed with its picture is heard through its own channel: `audio={{ volumeDb, muted, syncOffsetMs }}` on
  its `CtvStream`.
- A stream whose sound comes `from` another is placed with `audio={false}`, and the other stream is placed once in the
  same scene for its sound alone (`video={false}`: it takes no space), heard through its own channel. Not when that
  scene already hears it with its picture. `soundSources` in packages/shows says which, for the show, the resolver and
  `placedStreams` alike. A `from` that is the stream itself, or no stream of the organisation's, is its own sound.
- `CtvStream` carries sound and, unless `video={false}`, a picture (vignette's `media`).
- A source is heard only while the scene on air places it: an armed takeover is silent until it goes live, and the
  grid is silent while one is.
- The show's `volume_db` is vignette's master bus (`<Show mix>`). vignette's mix has no mute, so the show's `muted`
  mutes every channel.
- `sync_offset_ms` is vignette's range, −950 to 20000: positive delays the sound, negative holds the picture back. With
  OBS's inputs aligned on capture time (One moment across cameras), it is a trim for a microphone's own latency.

## Takeover

`takeover_stream_id` **arms** a stream: it is placed in the `takeover` scene, off air, so its picture is already
playing when it is cut to. `takeover_live` puts that scene on air.

What goes on air is only ever what someone asked to put there: a command that arms another stream, or disarms, without
also saying `takeoverLive` ends a live takeover (the new stream is armed, off air). One that says both, as chat's
`!takeover` does, cuts straight to the new stream. Arming the stream already armed changes nothing.

- `main` scene: the grid.
- `takeover` scene: black, the stream fitted whole (`fit="contain"`), its card under it.
- Nothing is drawn over either: that is the layers' over the grid's (see [Layers](#layers)).
- While a takeover is live the grid is not placed, so its inputs are released. Ending it brings the grid back through
  its cards.
- Any stream can take over. A camera stream taking over is "solo".

## Layers

A show is its base, the grid (packages/shows' `Broadcast`: the lineup in its layout, and the takeover), with its
layers stacked over it, bottom first (`show_layer`, by `position`, then ID). Each layer is a vignette stream of its own,
drawn over the base and the layers under it. What a layer draws is fixed when it is added, and is one of:

- **a composition**, from packages/shows' registry (`packages/shows/src/layers.ts`), by its key in `composition`, with
  its `params`; composed by the show's object. The registry has:

  | Composition | What it draws                                                              | Params               |
  | ----------- | -------------------------------------------------------------------------- | -------------------- |
  | `clock`     | the time in a zone, in the top right corner                                | `{ timeZone }`       |
  | `web`       | a page over the whole canvas: an overlay from Pogly or StreamElements, say | `{ url }` (`https:`) |

- **a stream from elsewhere**: a vignette stream composed by whoever serves it, at its `url` (`wss:`).

```
 OBS on the output's agent                       vignette
┌───────────────────────────────────┐
│ vignette/program        (program) │  obsStack: one scene nesting each one's,
│ ├─ vignette/<clock layer>/main    │  bottom first, only each one's active
│ ├─ vignette/<show>/takeover       │  scene shown: a takeover is a cut inside
│ └─ vignette/<show>/main           │  the base
│ vignette/<show>/…                 │  obsTarget per stream (program: false),
│ vignette/<clock layer>/…          │  each converging its own namespace
└───────────────────────────────────┘
```

- A composition is only what it draws: `defineLayer` (`packages/shows/src/layer.tsx`) wraps it in what every layer
  is, the base's canvas, one scene with no background, and the show's level as its master bus. Its params schema is
  its own: the API checks a new layer's params with it (`src/shows/layers.ts`), and the show's object checks them
  again whenever it composes, so a layer kept with params a newer schema refuses, or with a composition that is gone,
  is left out and logged, not composed to junk. Adding a composition is a registry entry in packages/shows and its
  parts in the studio (a view in `src/components/shows/layers/views.ts`, which the type requires, and an add dialog):
  no migration, and no change to the API.
- The base is a vignette show under the show's own ID, as it was before layers, so its scenes in OBS carry over; each
  layer the API composes is one under the layer's ID. The show's one object composes them all, keeps each one's
  bootstrap, and serves each at its own address: the base at `…/follow` (and `…/stream` for its frame pages), a layer
  at `…/layers/:layerId/follow` (`…/layers/:layerId/stream`).
- The base is always shown. `enabled` turns a layer off without taking it out: it keeps its place, and is still
  composed, so turning it on shows it at once, but nothing follows it.
- Members turn layers on and off and set their order (the whole list, bottom first, so two orders at once cannot
  leave a mix of both); administrators add a layer, at the top, and remove one. What a layer is (composition and
  params, URL, name) cannot change: remove it and add another.
- The agent follows the base and the layers shown now, each with a target of its own, and nests them in
  `vignette/program`, which goes on program once (the watchdog restores it after a crash). Its stack is all that
  converges vignette shows in that OBS, so the scenes of a layer it no longer follows are removed, and their inputs
  with them: a layer removed or turned off, and the base and layers of a show the output stopped following.
- `deviceConfiguration.get` v6 says the layers shown over the base in `show.layers`, bottom first, each
  `{ id, url, external }`; `show.url` is the base. An agent from before layers follows `show.url` alone.
- A stream from elsewhere is followed at its own URL, unsigned: the device's signature is for the API alone. It is
  given vignette's own sources only (no `ctv-stream`), so it can show pages, text and pictures but none of the
  organisation's exposures. A `web` layer's page runs in every OBS sending the show out and on every member's screen
  watching it. Every member reads params and URLs, so neither is a place for a secret, and both of these run
  third-party content: only administrators add them.
- The show's mix is every layer's master: a web page's sound is heard through it, and muting the show mutes it.
- A layer places no streams: only the base changes what an output reads or must reach, and only its exposures are
  drawn at sizes the relays are told.
- The studio stacks the same in the browser (vignette's `<Stack>`), on the show's page and an output's. The page
  places the stack's parts (`ShowStack`, `ShowStackStage`, `StageSound`, `StageStatus`) and writes each layer's row
  from the list's parts (`ShowLayerList`, `ShowLayerRow`, …), choosing what administrators alone see.
- Moving to layers, every show was given the clock it had drawn over the grid, reading Central Time, so what went
  out looked as it had. A new show starts with the same clock.

## Sync

`ShowHost.sync()` takes no state. Inside the object, one at a time, it reads the database as trusted code, normalises
the lineup, resolves, composes, and sends followers what changed only if the composition differs from what it keeps
(its snapshot but for the revision). It composes every time rather than comparing the state, because the composition
depends on its code too: a deployment that changes `packages/shows` changes what a show composes to with no row
changed. Later callers always see later rows, so nothing can apply stale state.

Syncs are level-triggered: one asked for while another runs is queued behind it, and every request meanwhile shares
that one, so a poke is never lost and at most one waits. A sync that fails (the database, the bundle's manifest) is
logged and changes nothing kept; it never resets the object, so followers stay connected, and the alarm tries again.

What pokes it:

1. A show command, after it commits: each is audited as a configuration change, and one on a show's own path pokes
   that show alone (`showId`).
2. Any other audited configuration change in the organisation, after it succeeds and its entry is written: one hook
   beside `audited('configuration')` pokes each of the organisation's shows. Locking a camera, adding an exposure and
   renaming a stream all arrive here.
3. A recorded health transition (src/health/consumer.ts), after it commits.
4. The object's own alarm, every minute while anyone follows it: the backstop for a missed poke, and the only way a
   subject that stopped reporting is noticed, since going stale writes nothing. Following sets it only when none is
   set, so following again and again cannot hold it off; it sets itself again after every sync, failed or not, and
   stops once nobody follows.

The first follow since the object started syncs it first, which is after every deployment: a fresh object rebuilds
itself, and one composed by older code is brought up to date before anyone is sent it. A frame page's follow, which
has no session, syncs only an object that has composed something, so nobody can make the API read the database for a
show that is not there. A sync that finds the show gone closes every socket (code 4404) and forgets everything,
alarm included: from then on its object answers 404. One that finds a layer gone closes that layer's sockets the same
way and forgets it.

A camera locked and unlocked again before the lock's poke has run comes back at its old place, not last: ranks are
cleared by the next sync, not in the transaction that locks it.

## Sizes

A delivery carries the picture its source gives. Where its protocol has a catalog, a MoQ broadcast's, it may carry
smaller pictures beside it, each described by what it is (`codedWidth`, `codedHeight`, `bitrate`): the `sizes` chosen
for that exposure, from Go live's ladder (1080, 720, 540, 360, each a shorter side). None is the default. There are no
named renditions anywhere: not on exposures, recorders, previews, connections, paths, tokens or metrics.

The database still has `exposure.renditions` and `recorder.rendition`, deprecated, read by nothing and left at their
defaults on new rows: the Worker still serving while a release's migrations run reads and writes them. A later
release drops them.

- **Readers say what size they need.** The studio's player sets `@moq/watch`'s `target: { width, height }` from the
  size it draws at (src/components/streams/moq-player.tsx), and the player picks the catalog's closest picture.
- **Sizes are per exposure, and only where MoQ carries them.** An exposure at a gateway published to by MoQ alone (the
  built-in relay, an organisation's Cloudflare MoQ) takes `sizes` (`organisations.streams.exposures.create` and
  `update`, version 2); any other is refused them (`sizes_not_carried`), since a path carries one picture.
- **Path protocols carry the one picture.** RTSP, RTMP, WebRTC and HLS on a MediaMTX gateway read one path per
  exposure, `<exposure>/live` (a preview's `<preview>/live`), as its MoQ broadcast is `<exposure>/live.hang`.
- **Recorders record the largest picture.**
- **One MoQ token covers the exposure's path**, so a reader changing size needs no new session.
- **Slots want 1920, 1280, 960 and 640 wide** (the layouts above, at 320 a unit), so the size that pays is 360 (640
  wide); 540 is optional.

### How an exposure's sizes are made

The agent sending the exposure is told its `sizes` on its duty (`deviceConfiguration.get` version 6) and publishes it
with the moq CLI it runs for every MoQ job, conservation.tv's build of it (https://github.com/conservationtv/moq,
CONSERVATIONTV.md there): `import rtsp` with `--camera-size`, reading the exposure's path from the agent's MediaMTX
over RTSP. That makes one broadcast, `<exposure>/live.hang`, with one catalog in the shape Go live gives readers:
`video/<short side>p` for each picture and `audio/source`. Each size is:

- **The camera's own encode, where its driver can make it**: an Axis camera listing a resolution of that shorter side
  in its own aspect ratio (`cameraSizeOrigin` in packages/cameras: VAPIX `resolution`, `videomaxbitrate`). The agent's
  MediaMTX pulls it from the camera at `<exposure>/size-<short side>` only while it is read. The CLI reads that path
  over RTSP for as long as it runs, into the same catalog and clock. It costs the agent nothing but the copy.
- **Otherwise made by `moq transcode`** (upstream's, a process of its own beside the publisher; not yet run by the
  agent), decoding the source's picture and encoding the size, again only while it is watched. It uses the machine's
  hardware encoder where it has one (VideoToolbox, Media Foundation, VA-API, V4L2, NVENC), and openh264 in software
  where it has none, which costs about a core per size watched. A Raspberry Pi 5 has none. The agent's `status.get` (version 2) warns of it (`software_encoding`), from what `moq encoder` says.

Each size is listed in the catalog from the start, at the bitrate the agent gives it. Its entry is replaced by what its
first frames say. The source is listed at the bitrate nominal for its size (720p at 3 Mb/s), since a player weighing
bitrates against its bandwidth, as @moq/watch does, passes over a picture listed without one. A size the source is no
larger than is left out. So is a made size too close in pixels to a larger picture (more than 0.6 of it), as Go live
fits its own.

Every input is on the broadcast's one clock (moq-mux's `Clock`, one per publisher process), and the catalog says where
that clock is in wall time: `sync.clock = { wall, timescale }`, the wall-clock time of timestamp zero, so a frame's
capture time is `wall + pts`. The RTSP import maps each session's RTP time onto it from the sender reports the agent's
MediaMTX sends, so the camera's own sizes are on the source's timeline, and a player moves up to a picture only once it
has caught up with the one it shows (within 100 ms, for @moq/watch). A size `moq transcode` makes copies the source's
timestamps. What a sender report's wall time means is the agent's to choose, per camera (`useAbsoluteTimestamp` on its
paths):

- **When the frame reached the agent** (MediaMTX's default): one clock for every camera on the agent, which is on NTP,
  late by each camera's own encode and network latency (constant, 50–300 ms).
- **When the camera says it captured it**, only while the camera's clock is trusted: the agent's probe reads a sender
  report from each camera every half minute and reports how far its clock is from the agent's (`camera.clock.offset`,
  positive when the camera's is ahead). A camera is trusted once it has been within 150 ms for ten minutes running, and
  no longer once it has been beyond 500 ms for a minute (cameras/clock.ts), so a camera near the line never flaps its
  paths, which a changed flag restarts. A camera with no NTP, often hours out, is never trusted.

The agent reports its own clock too (`machine.clock.offset`, from `chronyc tracking` or `w32tm /stripchart` where
they are installed), so a wrong agent clock is a finding about the device rather than about every camera on it. A
pushed source (RTMP from a phone, OBS) has no capture clock: its frames are stamped as they reach the publisher.

The catalog is withheld until the source's picture, and its sound if it has any, are known. The OBS agent's relay
(`moq export rtmp`) takes its tracks from the first catalog it sees, so it never sees the sound without the picture.

The fork is upstream's CLI 0.22 (`moq-cli`, beside stock `moq-relay` 0.22.1 on the relays), with conservation.tv's
patches carried on it. It is released on a `v0.22.2-ctv.N` tag by its own workflow, for Linux (x86_64 and arm64), macOS
(arm64) and Windows (x86_64), with transcoding built in. The agent pins each platform's build by checksum
(binaries/moq.ts). A build to run before a release is the runner's `AGENT_MOQ`, which the gateway and the OBS output
both use.

### One moment across cameras

Each OBS input is `moq export rtmp --delay 800ms --delay-from capture` (output/obs/relay.ts): every frame is pushed
into the program MediaMTX 800 ms after its capture, on the broadcast's `sync.clock` read against the OBS machine's
clock, so every MoQ input of the programme is the same distance behind its camera, and cameras whose paths differ in
latency line up in OBS. That is the programme's glass-to-OBS latency: a frame that arrives later than that is dropped
as late, and video resumes at the next keyframe. Every input takes the same delay, so one whose broadcast advertises no
clock, which `moq` paces from its arrival instead (with a warning, and the agent's "not aligned" warning for the
stream), runs behind the rest only by its own latency. A pulled input (RTSP, RTMP, SRT) is not paced. The OBS machine's
clock error moves every input alike, so it changes latency, not alignment. An input whose frames keep missing the
deadline once it has joined (15 dropped within 5 s, after its first 5 s), as when its latency and the clocks' skew are
past 800 ms, would be black: the agent warns and starts it again paced from its arrival (`--delay 300ms`), out of step
with the rest but on air, until it is read by another delivery.

`sync_offset_ms` stays a trim on top of that: with inputs aligned, a picture from one stream and sound from another are
already in step, so the offset corrects a microphone's own latency, not the network's. Every stored offset was reset to
0 when capture-time alignment came in (the studio API's migration `reset_sync_offsets`), since the old values corrected
skew that is gone.

In the studio's browser views, a grid of cameras shows one moment too: a `<SyncGroup>` (src/components/streams/
sync-group.tsx, around the cameras page's grid, the camera controls' list and a show's stage) sets the `delay` of each
player within so all of them are the same distance behind capture, the most any of them needs (sync-group-delay.ts),
reckoned at most once a second, moved only by more than 50 ms, and capped at 2 s: a member on a terrible link falls out
rather than dragging the rest. A player whose broadcast has no `sync.clock`, or any player outside a group, keeps
`@moq/watch`'s own `"auto"` delay. What a member needs of its own is the delay `"auto"` resolved to before the group set
one, since `@moq/watch` 0.22 does not say what it would measure once a delay is fixed.

### The size OBS reads

The OBS agent's relay for a stream read by MoQ sends the rendition that suits the size the show draws it at, and
switches it mid-stream, so OBS's input never changes or reconnects. The agent works each stream's size out from the
show's snapshot: the largest any of its pictures is drawn in the scene on programme, the whole picture as fitted, in
canvas pixels (output/show/ctv-stream.ts). A stream placed but not drawn there gets the smallest rendition. The agent
sends the sizes on a local socket of each stream's own, which it hosts and admits the relay to by a secret
(output/obs/drawn-sizes.ts, gateway/streams/sockets.ts), and the relay follows them with
`moq export rtmp --rendition-selection-socket <path>`:

- The relay sends the smallest rendition at least that large, or the largest when none is. A stream no show places
  gets the best.
- A larger size is sent at once, and a smaller one only once it has held for 10 s.
- A switch happens at the new rendition's first keyframe after what was sent, so it waits up to a keyframe interval.
  Its parameter sets go in band, which FFmpeg, and so OBS's media source, follows. Vignette fits a stream into its
  frame by OBS's bounds, so a picture of another size still fills the same place.

So a stream that goes on programme larger is soft until its next keyframe. Checked against OBS on macOS (VideoToolbox
decoding), not yet against the Windows OBS agent's hardware decoding.

Not checked yet: how `@moq/watch` takes a size whose catalog entry changes when its first frames arrive, or a relay
serving a re-subscriber the last group it cached of a size nobody watched since; and two exposures of one camera each
decode its picture for the sizes they make.

## Operations

| Operation                                     | Who              | What                                                                                      |
| --------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| `organisations.shows.list`, `get`             | members          | gains `slots`, `volumeDb`, `muted`, `takeoverStreamId`, `takeoverLive`; `get` the lineup  |
| `organisations.shows.get` v2                  | members          | also `takeoverMix`, how the armed stream is mixed; `unreachable`, what outputs can't read |
| `organisations.shows.controls.update`         | members          | `slots`, `volumeDb`, `muted`, `takeoverStreamId`, `takeoverLive`                          |
| `organisations.shows.lineup.swap`             | members          | `{ a, b }`, each `{ streamId }` or `{ position }`                                         |
| `organisations.shows.lineup.add`              | members          | `{ streamId }`: one of `addable`, at the end                                              |
| `organisations.shows.lineup.remove`           | members          | `{ stream }`, `{ streamId }` or `{ position }`: out of the lineup                         |
| `organisations.shows.streams.mix`             | members          | a stream's `volumeDb`, `muted`, `syncOffsetMs`, `audioStreamId` in the show               |
| `organisations.streams.connect`               | members, devices | read a stream by whatever delivers it, or publish a pushed one (`action: publish`)        |
| `organisations.streams.personal.ensure`       | publishers       | the stream you go live on from a `phone` or a `computer`, made the first time             |
| `organisations.streams.encoder.ensure`        | publishers       | what an encoder pastes, and the key; makes the chain                                      |
| `organisations.streams.key.replace`, `delete` | publishers       | a new key, or none                                                                        |
| `organisations.streams.live.list`             | members          | which of the organisation's exposures are live now                                        |
| `organisations.outputs.*` v2                  | as v1            | `list`, `get`, `create`, `update` gain `inputGatewayId`                                   |
| `organisations.chatCommands.*` v2             | as v1            | `list`, `get`, `create`, `update` gain the `showSwap` and `showTakeover` actions          |
| `organisations.shows.compose`                 | members          | deprecated, in its released shape: it only syncs the show, and answers once it has        |
| `organisations.streams.exposures.*` v2        | as v1            | `create`, `update` without `renditions`; `connect` without `rendition` or `renditions`    |
| `organisations.streams.recorders.*` v2        | as v1            | `create`, `update` without `rendition`: a recorder records the largest picture            |
| `organisations.outputs.previews.connect` v2   | as v1            | without `rendition` or `renditions`                                                       |
| `deviceConfiguration.get` v4                  | devices          | a path names no rendition; a publisher names the one `path` it reads; pushed paths        |
| `deviceConfiguration.get` v4                  | devices          | `relays`: the stats to read and the exposures to watch; `mediamtx` has no `stats`         |
| `organisations.members.grantPublisher`        | administrators   | give a member `streamPublisher`; `revokePublisher` takes it away                          |
| `organisations.streams.exposures.connect` v3  | as v2            | `protocols`, in the caller's order of preference, in place of one `protocol`              |
| `organisations.outputs.previews.connect` v3   | as v2            | `protocols`, in the caller's order of preference, in place of one `protocol`              |
| `deviceConfiguration.get` v5                  | devices          | publishers and previews without a protocol; publishers at any gateway, with `credentials` |
| `organisations.gateways.*` v2                 | as v1            | `list`, `get`, `create`, `update` gain `origin`: `manual` or `connected`                  |
| `organisations.shows.list`, `get` v2          | members          | gain `layers`, bottom first                                                               |
| `organisations.shows.layers.add`              | administrators   | `{ name?, composition, params }` or `{ name?, url }`: at the top                          |
| `organisations.shows.layers.update`           | members          | `{ enabled }`                                                                             |
| `organisations.shows.layers.order`            | members          | `{ layerIds }`: every one of the show's layers, bottom first                              |
| `organisations.shows.layers.remove`           | administrators   | the layer's followers are closed with 4404                                                |
| `organisations.shows.layers.follow`           | members, devices | versionless WebSocket: one layer the API composes, as `follow` is the base                |
| `deviceConfiguration.get` v6                  | devices          | `show.layers`: those shown over the base, bottom first, each `{ id, url, external }`      |
| `organisations.shows.frames.list`             | members          | each layout of 2–6 slots: `frame` (`default`, `none`, `custom`) and its picture's `url`   |
| `organisations.shows.frames.set`              | administrators   | `{ frame: 'default' }`, `{ frame: 'none' }`, or `{ frame: 'custom', data }` (PNG, base64) |

`get` returns the show's `lineup`, in order: each stream with its `position` (from 1), or none while it is skipped
(`absence: locked`), and its `show_stream` settings; and `addable`, the streams that could be added, each with its
`source` (`camera` or `pushed`) and `state` (`ready`, `locked`, `disabled`, `undelivered`, or `live`). `lineup.swap`
answers with the same `lineup`; `lineup.add` and `lineup.remove` with `lineup` and `addable`. A stream out of the
lineup has no row there to mix, so `get` also says how the armed takeover is mixed (`takeoverMix`, null with none armed), which is where the show's controls
set its level and mute. And it says what the outputs following the show cannot read (`unreachable`,
src/shows/reach.ts; see [What an output cannot reach](#what-an-output-cannot-reach)).

The mix is `streams.mix`, not `streams.update`: the SDK names an operation by its last two segments, and
`streams.update` would collide with `organisations.streams.update`.

`organisations.streams.live.list` (`GET /organisations/:id/streams/live`) answers
`{ exposures: [{ id, streamId, gatewayId, live, checkedAt }] }`, oldest first: `live` is null where the gateway cannot
say (see [Going live](TEMP-signal-plan.md)), and `checkedAt` is when it said so.

The versions of the operations above released while exposures named renditions (`streams.list` and `get` v1,
`topology.get` v1 and v2, `exposures.*` v1, `recorders.*` v1, `previews.connect` v1, `deviceConfiguration.get` v1
to 3) answer as if every exposure, recorder and preview offered `default` alone (src/topology/renditions.ts). They
accept the `renditions` an old client sends, and ignore them; a `rendition` other than `default` to connect to or
record is `rendition_not_offered`.

The versions of `organisations.chatCommands.*` released before show commands do not tell of them: `list` leaves them
out, and `get` and `update` answer `not_found` for one (an `update` changes nothing).

`organisations.streams.connect` takes `{ protocols, action, networkId }` (`action` is `read` when left out;
`networkId` is the publisher's network, publishing only) and answers `{ exposureId, gatewayId, connection }`, where
`connection` is what `organisations.streams.exposures.connect` answers. Publishing is refused for a stream with a
source (`not_pushed`), and where no gateway the publisher reaches takes a protocol it named (`no_ingest`). The versions of
`organisations.topology.get` and `organisations.status.get` released before this still say what a show places in
exposures: `placed` is every exposure of each stream it places, and a show's status is those streams' sources and
deliveries.

## Chat

The layout and audio commands of the standard chat commands act on the show the triggering agent's output follows
([chat.md](chat.md)): `!swap`, `!slots`, `!scenecams`, `!takeover`, `!livecams`, `!mute`, `!unmute`,
`!setvolume`, `!getvolume` and `!resetvolume`. The studio API runs them as the answer to the use (`ran`, with a
reply), so the agent carries nothing (src/chat/shows.ts). With no show (or under `external` control) a use is
`unavailable`.

- `!swap a b`: each a position (a number) or a name. Both must be in the lineup with a position: a locked camera is
  switched off, and a stream out of it is added from the show's controls.
- `!slots n`: the layout, from 0 to 6 slots (`show.slots`). The lineup is untouched: the first n positions are on
  screen.
- `!takeover x`: a name or `off`. A name arms that stream and puts it on air at once; `off` ends the takeover: not
  live, and disarmed. Any stream can take over but one whose camera is locked or disabled. `!livecams` is
  `!takeover off`.
- `!mute`, `!unmute`, `!setvolume`, `!resetvolume` write `show_stream`'s `muted` and `volume_db`, making the row a
  stream has none of; `!unmute all` clears the show's own `muted` too.

A word of digits alone is a position, from 1. Any other word is a name: it matches a stream's code, its name, or its
source camera's name and aliases, compared as chat compares names (`chatName`). The lineup's streams are matched
first, so a camera with other streams is still found; then any of the organisation's, so a name off the lineup says
why. No match, an ambiguous name, a position past the end, a stream out of the lineup and a missing word are
`unresolved`, with a reply told only to a moderator or the broadcaster, as for cameras. Camera commands find their
camera the same way (`calledIn`, `onlyOne` in src/chat/resolve.ts), and by position through the lineup.

The decision is pure, from facts read first: the show is read holding its row, its lineup normalised in memory. Once
the command's turn on the show is taken, in the same transaction, the normalised ranks and the change are written;
the show is poked after the transaction commits.

## Not checked yet

Nobody has seen any of this run with a browser stage, OBS, a phone or a deployed relay: what was checked is said where
it was, and everything else is only typechecked, linted and unit-tested.

- A show end to end: composed in the show's object, followed by an output's agent, and played in OBS from its inputs
  (cards, layouts, takeover, the lineup's order, chat's `!swap` and `!takeover`).
- Whether an OBS media source goes transparent, or holds its last frame, when its relay stalls.
- Whether OBS keeps an input playing in a scene that is not on programme.
- Frames in OBS and the studio's stage: that each default lines up with its layout's cameras, that a changed picture
  is downloaded before it is drawn, and the Frames section's menus and upload. Composing the grid with a default, no
  and a custom frame was checked in Node, and the API's PNG checks against the 1080p and 4K renders.
- `fit="contain"` when a picture is not the shape its source declares.
- The relay's `/announced` answer from a deployed relay, and whether one node of a cluster announces what its peers
  have: it was read from moq-relay's source, never exercised.
- Sound in OBS and the studio: the composition's channels are checked, not what a target plays.
- A ladder end to end: `@moq/watch` switching between two encodes of one camera in one broadcast (see
  [Sizes](#sizes)). A browser publishing MoQ now sends two; never watched.
- Going live in a real browser, on a phone or a computer: nothing in the studio's publisher was run in one (camera
  permission, `@moq/publish` against the deployed relay, WHIP against an agent's MediaMTX, Safari's fallback on an
  iPhone).
- RTMPS from OBS: the same answers as RTMP, but not exercised (no certificate here).
- Sound from WHIP: MediaMTX's RTMP reader skips Opus (`skipping track 1 (Opus)`), so a browser or OBS publishing by
  WHIP is republished to conservation.tv without sound, and an output's agent pulling it from the gateway forwards it
  into OBS's input by RTMP without sound too. It is heard only by a WebRTC reader of the gateway itself. MoQ from a
  browser, and RTMP from OBS (AAC), carry it. Tried on 2026-11-26 with the pinned moq CLI (0.14.7), MediaMTX 1.21.2 and
  ffmpeg 8.1 pushing H.264 and Opus by WHIP: `moq import rtmp --connect` from the path gives a catalog with no audio;
  `moq import rtc --connect <path>/whep` (WHEP) starts an Opus track, but its session to MediaMTX never connected on
  loopback (MediaMTX: `deadline exceeded while waiting connection`) and the CLI exited. So there is no cheap fix with the
  pinned tools: it needs that WHEP route made to work and checked, or Opus turned into AAC (ffmpeg, which no agent
  carries).
- Who covers an exposure on the relay ([Health and stats without an agent](TEMP-signal-plan.md)): the
  fallback agent watching a browser's MoQ broadcast, and the health that follows, were never run against a relay.
- The studio since the last of these changes: Go live and encoder settings shown only to publishers, letting a member
  go live from the Members settings, the takeover's sound control, and the stream, output, overview and device views
  reading each part's status from `organisations.status.get`. Typechecked and linted, never seen in a browser.
- The warnings of what an output cannot reach, and an output's **Reads streams from** setting: typechecked, linted and
  served by the scenarios' `site-only` world, never seen in a browser.
- An IRLrelays relay end to end: no relay has been bought, so the dashboard's URL shapes, the stats page's answer
  (`publishers`, each with a `bitrate` in kilobits a second), and the agent's MediaMTX pulling the playback URL by SRT
  were taken from IRLrelays' guides and NOALBS's `SrtLiveServer` format, never exercised. The singular check, the
  agent polling a stats page and the health that follows, and the relay's studio views are typechecked and linted
  only.
- What is made as it is, and one at a time ([Made as, and one at a time](TEMP-signal-plan.md)): the grants,
  the triggers, the relay's unique identity and the one forward on for a channel were tried in a scratch database with
  every migration applied (2026-12-04). The refusals the API adds on top (`immutable`, `unsupported_delivery`, a camera
  as a publisher, a source that is not a camera) are typechecked and linted, never called; the studio's dialogs for
  them were never seen in a browser.
- Revoking reads: nothing does yet ([How long a read lasts](#how-long-a-read-lasts)), so a show's reads still last
  an hour.
