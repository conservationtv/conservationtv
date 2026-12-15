import type { FC } from 'react';
import {
  Color,
  Image,
  Layer,
  Pending,
  Scene,
  Show,
  Text,
  type AudioChannelInput,
  type PendingProps
} from '@strangecyan/vignette';

import { CtvStream } from './ctv-stream.ts';
import { frameOf, type ShowFrames } from './frames.ts';
import { canvasOf, GRID_UNITS, layoutOf, type CanvasSize, type SlotRect } from './layouts.ts';
import { outline } from './outline.ts';
import { soundFrom, soundSources, type BroadcastCard, type BroadcastState, type BroadcastStream } from './state.ts';

// An organisation's broadcast (docs/shows.md), in two scenes, drawn at the canvas of its orientation (src/layouts.ts):
// 1920×1080 landscape or 1080×1920 portrait. `main` is the grid: the show's layout (src/layouts.ts), each position
// holding a lineup camera's stream over its card, or the empty card where there are fewer cameras than slots; over them
// the layout's frame (src/frames.ts: its default, the show's own, or none), and over that each camera's name, centred
// across the top of its slot. `takeover` is one stream, fitted whole on black over its card. Both are opaque. It is the
// show's base, composed under the show's own ID: what else the show draws, such as a clock (clock.show.tsx) or a page
// (web.show.tsx), are its layers (layer.tsx), each a show of its own composed under its layer's ID, stacked over it by
// the output's agent in OBS and by the studio's stage. The show is on whichever scene its takeover says: `takeover`
// while one is live, else `main`. An armed takeover is placed in its scene off air, so its picture is already playing
// when it is cut to; while one is live the grid is not placed, so its cameras' inputs are released, and ending it
// brings the grid back through their cards.
//
// A card is under every video, and the video is always placed: a stream's health only chooses which card is there, so
// a late or wrong verdict can never hide a live picture, and a picture that returns covers its card at once. Cards and
// labels are built from the show's own colour and text sources, set in Nunito (`assets/fonts/Nunito.woff2`, from the
// bundle `vignette bundle` builds beside the frames' page), and scaled to their slot.
//
// Each video is in a `<Pending hold>` boundary of its slot (`holdOf`): when a slot's stream is swapped for one that has
// not drawn yet, each target keeps the old picture over it until the new one has, rather than showing the card between
// them. A slot is named for its position for this, since a boundary is its layer's; a video is still named for its
// stream, and targets match a picture by its source, so a stream that moves to another slot keeps playing.
//
// Each stream placed with its picture is heard through its own channel (its level, mute and sync offset in the show),
// unless its sound comes `from` another stream: then it is placed without sound, and that other stream is placed once
// in the same scene for its sound alone, taking no space. A source is heard only while the scene on air places it, so
// an armed takeover is silent until it goes live, and the grid is silent while it is off. The show's own level is
// vignette's master bus (`<Show mix>`); vignette's mix has no mute, so muting the show mutes every channel.
//
// A show is a pure function of its state: it is composed afresh for each change, in a Durable Object that hibernates
// between them, so it holds no state and starts nothing (the lint rules for `*.show.tsx` refuse hooks and timers).

/**
 * Each stream's frame, which its layer fits into its slot: a camera's, 16:9, whatever the show's orientation. A slot of
 * another orientation crops it, centred.
 */
const STREAM_SIZE = { width: 1920, height: 1080 };

/** The slot a label and a card are sized for: 2×2 units of a landscape canvas. Other slots scale them (`scaleOf`). */
const REFERENCE_SLOT = { width: 640, height: 360 };

const FILL = { position: 'absolute', width: '100%', height: '100%' } as const;

/** The font the broadcast's text is set in: an asset of the show's bundle. */
const FONT = 'fonts/Nunito.woff2';

/** A label's height, type size, outline width and inset in the reference slot; other slots scale them (`scaleOf`). */
const LABEL_HEIGHT = 48;
const LABEL_FONT_SIZE = 26;
const LABEL_OUTLINE = 2;
const LABEL_INSET = 16;

/**
 * How far a frame moves every name down, in canvas pixels. A frame's bars are about 20 wide, centred on the slots'
 * edges, so one covers the top 10 of the slot under it: a name clears it with room to spare. The bars are the same width
 * in every layout, so this doesn't scale with the slot.
 */
const LABEL_FRAME_DROP = 16;

/** A card's type size in the reference slot. */
const CARD_FONT_SIZE = 32;

/** The scenes: the grid, and a takeover. */
const MAIN = 'main';
const TAKEOVER = 'takeover';

/** What a card is: a stream's health (`BroadcastCard`), or an empty slot. */
type CardKind = BroadcastCard | 'empty';

/** Each card's colour, and what it says, if anything. */
const CARDS = {
  loading: { color: '#101010', text: 'Loading' },
  offline: { color: '#1a1a1a', text: 'Offline' },
  empty: { color: '#080808', text: undefined }
} satisfies Record<CardKind, CardLook>;

interface CardLook {
  color: string;
  text: string | undefined;
}

/**
 * What a slot's boundary does when its stream is swapped for one not drawn yet: keeps the old picture until the new
 * one draws, unless the new one is judged offline. A hold has no timeout of its own, so this is what ends one for a
 * stream that will not draw: its verdict recomposes the show without the hold, and the old picture, and its sound, go.
 */
function holdOf(stream: BroadcastStream): PendingProps['hold'] {
  return stream.card === 'offline' ? 'none' : 'previous';
}

/** Where a slot sits on the canvas: a unit of its grid is a sixth of the canvas each way. */
function placement([column, row, width, height]: SlotRect, canvas: CanvasSize) {
  const unit = { width: canvas.width / GRID_UNITS, height: canvas.height / GRID_UNITS };
  return {
    position: 'absolute',
    left: column * unit.width,
    top: row * unit.height,
    width: width * unit.width,
    height: height * unit.height
  } as const;
}

/**
 * How much a slot scales its label and card text by: 1 for the reference slot (640×360), and by whichever side of the
 * slot is shorter for its orientation, so the text fits it either way.
 */
function scaleOf(rect: SlotRect, canvas: CanvasSize): number {
  const { width, height } = placement(rect, canvas);
  return Math.min(width / REFERENCE_SLOT.width, height / REFERENCE_SLOT.height);
}

/** The whole canvas, as a slot: what a takeover fills. */
const WHOLE: SlotRect = [0, 0, GRID_UNITS, GRID_UNITS];

export interface BroadcastProps {
  /** The grid layer's ID: vignette's show ID, so its resources in OBS are its own (`vignette/<id>/…`). */
  id: string;
  state: BroadcastState;
  /**
   * The show's own frames, by layout: each an asset its setup lists, or null for none. A layout left out has its
   * default (src/frames.ts).
   */
  frames?: ShowFrames;
}

/** The broadcast: the grid and the takeover, on whichever the takeover says. */
export const Broadcast: FC<BroadcastProps> = ({ id, state, frames }) => {
  const canvas = canvasOf(state.orientation);
  const live = state.takeover?.live ?? false;
  const grid = live ? [] : state.cameras;
  const takeover = state.takeover === null ? [] : [state.takeover];
  return (
    // An output's agent nests the active scene in its stack's scene, which it keeps on program
    // (apps/agent/rust/output/src/show/mod.rs); a browser shows it.
    <Show id={id} canvas={canvas} activeScene={live ? TAKEOVER : MAIN} mix={{ volumeDb: state.mix.volumeDb }}>
      <Scene id={MAIN}>
        <Layer id="background" style={FILL}>
          <Color color="#000000" />
        </Layer>
        {live ? null : <Grid state={state} canvas={canvas} frame={frameOf(frames, state.orientation, state.slots)} />}
        <Sounds state={state} pictured={grid} prefix="sound" />
      </Scene>
      <Scene id={TAKEOVER}>
        <Layer id="background" style={FILL}>
          <Color color="#000000" />
        </Layer>
        {state.takeover === null ? null : <Takeover state={state} canvas={canvas} stream={state.takeover} />}
        <Sounds state={state} pictured={takeover} prefix="takeover-sound" />
      </Scene>
    </Show>
  );
};

/** A stream that can be heard, as vignette mixes it: its own channel, muted while the whole show is. */
function heardChannel(state: BroadcastState, streamId: string): AudioChannelInput {
  const channel = state.audio[streamId];
  if (channel === undefined) return { muted: state.mix.muted };
  const { volumeDb, syncOffsetMs } = channel;
  return { volumeDb, muted: channel.muted || state.mix.muted, syncOffsetMs };
}

/** The channel a stream placed with its picture is heard through: none when its sound comes from another stream. */
function pictureChannel(state: BroadcastState, streamId: string): AudioChannelInput | false {
  return soundFrom(state.audio, streamId) === undefined ? heardChannel(state, streamId) : false;
}

interface SoundsProps {
  state: BroadcastState;
  /** The streams the scene places with their pictures. */
  pictured: readonly BroadcastStream[];
  /** What the scene's sound sources' IDs begin with, so no two scenes share one. */
  prefix: string;
}

/** The streams a scene places for their sound alone (`soundSources`): each taking no space, heard as its own. */
const Sounds: FC<SoundsProps> = ({ state, pictured, prefix }) => {
  const [first] = pictured;
  if (first === undefined) return null;
  const sources = soundSources(
    pictured.map(stream => stream.streamId),
    state.audio
  );
  return sources.map(streamId => {
    const id = `${prefix}-${streamId}`;
    return (
      <Layer key={id} id={id}>
        <CtvStream
          id={id}
          organisationId={first.organisationId}
          streamId={streamId}
          exposureId={state.exposures?.[streamId]}
          size={STREAM_SIZE}
          video={false}
          audio={heardChannel(state, streamId)}
        />
      </Layer>
    );
  });
};

interface GridProps {
  state: BroadcastState;
  canvas: CanvasSize;
  /** The layout's frame: an asset of the show's, or null for none. */
  frame: string | null;
}

/**
 * The layout's positions in order, each a camera, or the empty card past the last camera; the frame over them all; and
 * each camera's name over that, so a frame never covers one.
 */
const Grid: FC<GridProps> = ({ state, canvas, frame }) => {
  const rects = layoutOf(state.orientation, state.slots);
  const slots = rects.map((rect, index) => {
    const camera = state.cameras[index];
    if (camera === undefined)
      return <EmptySlot key={`empty-${String(index)}`} rect={rect} canvas={canvas} position={index + 1} />;
    return (
      <CameraSlot
        key={`slot-${String(index + 1)}`}
        state={state}
        camera={camera}
        rect={rect}
        canvas={canvas}
        position={index + 1}
      />
    );
  });
  const labels = rects.flatMap((rect, index) => {
    const camera = state.cameras[index];
    if (camera === undefined) return [];
    const id = `label-${String(index + 1)}`;
    return [<Label key={id} id={id} text={camera.name} rect={rect} canvas={canvas} framed={frame !== null} />];
  });
  return (
    <>
      {slots}
      {frame === null ? null : (
        <Layer id="frame" style={FILL}>
          <Image src={frame} />
        </Layer>
      )}
      {labels}
    </>
  );
};

interface CameraSlotProps {
  state: BroadcastState;
  camera: BroadcastStream;
  rect: SlotRect;
  canvas: CanvasSize;
  /** The slot's position, from 1. */
  position: number;
}

/**
 * One camera in its slot: its card, and its video over it (its name is drawn apart, over the frame: `Grid`). The
 * slot's layers are named for its position, so the video's boundary is the same one when the slot's stream is swapped
 * (`holdOf`). The video's layer
 * and source are named for its stream, so a stream that moves to another slot keeps playing where it moved, at its new
 * size, rather than its player being replaced. The video is cropped to fill the slot, centred.
 */
const CameraSlot: FC<CameraSlotProps> = ({ state, camera, rect, canvas, position }) => {
  const slot = `slot-${String(position)}`;
  const id = `camera-${camera.streamId}`;
  const scale = scaleOf(rect, canvas);
  return (
    <Layer id={slot} style={placement(rect, canvas)}>
      <Card id={`${slot}-card`} kind={camera.card} scale={scale} />
      <Pending hold={holdOf(camera)}>
        <Layer id={id} style={FILL} fit="cover">
          <CtvStream
            id={id}
            organisationId={camera.organisationId}
            streamId={camera.streamId}
            exposureId={state.exposures?.[camera.streamId]}
            size={STREAM_SIZE}
            audio={pictureChannel(state, camera.streamId)}
          />
        </Layer>
      </Pending>
    </Layer>
  );
};

interface EmptySlotProps {
  rect: SlotRect;
  canvas: CanvasSize;
  position: number;
}

/** A position with no camera: the empty card. */
const EmptySlot: FC<EmptySlotProps> = ({ rect, canvas, position }) => {
  return (
    <Layer id={`empty-${String(position)}`} style={placement(rect, canvas)}>
      <Card id={`empty-card-${String(position)}`} kind="empty" scale={scaleOf(rect, canvas)} />
    </Layer>
  );
};

interface TakeoverProps {
  state: BroadcastState;
  canvas: CanvasSize;
  stream: BroadcastStream;
}

/**
 * The takeover's stream, fitted whole over its card; a source of its own, apart from the grid's. Its slot is one layer
 * whichever stream it is, so a takeover switched to another stream holds the old picture until the new one draws, as a
 * grid slot does (`holdOf`).
 */
const Takeover: FC<TakeoverProps> = ({ state, canvas, stream }) => {
  const id = `takeover-${stream.streamId}`;
  return (
    <Layer id="takeover-slot" style={FILL}>
      <Card id="takeover-card" kind={stream.card} scale={scaleOf(WHOLE, canvas)} />
      <Pending hold={holdOf(stream)}>
        <Layer id={id} style={FILL} fit="contain">
          <CtvStream
            id={id}
            organisationId={stream.organisationId}
            streamId={stream.streamId}
            exposureId={state.exposures?.[stream.streamId]}
            size={STREAM_SIZE}
            audio={pictureChannel(state, stream.streamId)}
          />
        </Layer>
      </Pending>
    </Layer>
  );
};

interface CardProps {
  id: string;
  kind: CardKind;
  scale: number;
}

/** A card filling its slot: its colour, and what it says centred over it. */
const Card: FC<CardProps> = ({ id, kind, scale }) => {
  const look = CARDS[kind];
  return (
    <Layer id={id} style={FILL}>
      <Layer id={`${id}-color`} style={FILL}>
        <Color color={look.color} />
      </Layer>
      {look.text === undefined ? null : (
        <Layer id={`${id}-text`} style={FILL}>
          <Text
            text={look.text}
            font={FONT}
            style={{
              fontFamily: 'Nunito',
              fontWeight: 700,
              fontSize: CARD_FONT_SIZE * scale,
              color: '#8a8a8a',
              textAlign: 'center',
              verticalAlign: 'middle',
              textWrap: 'nowrap',
              maxLines: 1
            }}
          />
        </Layer>
      )}
    </Layer>
  );
};

interface LabelProps {
  id: string;
  text: string;
  /** The slot it names. */
  rect: SlotRect;
  canvas: CanvasSize;
  /** Whether a frame is drawn over the slots, which the name sits below. */
  framed: boolean;
}

/** A name centred across the top of its slot (below a frame's bar), white with a black outline, sized for the slot. */
const Label: FC<LabelProps> = ({ id, text, rect, canvas, framed }) => {
  const scale = scaleOf(rect, canvas);
  const inset = LABEL_INSET * scale;
  const { left, top, width } = placement(rect, canvas);
  const drop = framed ? LABEL_FRAME_DROP : 0;
  return (
    <Layer
      id={id}
      style={{
        position: 'absolute',
        top: top + drop,
        left: left + inset,
        width: width - 2 * inset,
        height: LABEL_HEIGHT * scale
      }}
    >
      <Text
        text={text}
        font={FONT}
        style={{
          fontFamily: 'Nunito',
          fontWeight: 700,
          fontSize: LABEL_FONT_SIZE * scale,
          color: '#ffffff',
          textShadow: outline(LABEL_OUTLINE * scale),
          textAlign: 'center',
          verticalAlign: 'middle',
          textWrap: 'nowrap',
          maxLines: 1
        }}
      />
    </Layer>
  );
};
