import type { FC } from 'react';
import {
  Color,
  Frame,
  Layer,
  Pending,
  Scene,
  Show,
  Text,
  Use,
  type AudioChannelInput,
  type PendingProps
} from '@strangecyan/vignette';

import { Clock } from './clock.frame.tsx';
import { CtvStream } from './ctv-stream.ts';
import { GRID_UNITS, layoutOf, type SlotRect } from './layouts.ts';
import { outline } from './outline.ts';
import { soundFrom, soundSources, type BroadcastCard, type BroadcastState, type BroadcastStream } from './state.ts';

// An organisation's broadcast (docs/shows.md), in two scenes. `main` is the grid: the show's layout (src/layouts.ts),
// each position holding a lineup camera's stream over its card, with its name centred across its top, or the empty
// card where there are fewer cameras than slots. `takeover` is one stream, fitted whole on black over its card. Both
// end with the same overlay, the show's own layers: a clock in Central Time in the top right corner. The show is on
// whichever scene its takeover says: `takeover` while one is live, else `main`. An armed takeover is placed in its
// scene off air, so its picture is already playing when it is cut to; while one is live the grid is not placed, so its
// cameras' inputs are released, and ending it brings the grid back through their cards.
//
// A card is under every video, and the video is always placed: a stream's health only chooses which card is there, so
// a late or wrong verdict can never hide a live picture, and a picture that returns covers its card at once. Cards and
// labels are built from the show's own colour and text sources, set in Nunito (`assets/fonts/Nunito.woff2`, from the
// bundle `vignette bundle` builds beside the clock's page), and scaled to their slot.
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
// between them, so it holds no state and starts nothing (the lint rules for `*.show.tsx` refuse hooks and timers); the
// clock keeps time in its own page.

const CANVAS = { width: 1920, height: 1080 };

const UNIT = { width: CANVAS.width / GRID_UNITS, height: CANVAS.height / GRID_UNITS };

const FILL = { position: 'absolute', width: '100%', height: '100%' } as const;

const FONT = 'fonts/Nunito.woff2';

const CLOCK_TIME_ZONE = 'America/Chicago';

const CLOCK_SOURCE = 'clock';

const CLOCK_PLACEMENT = { position: 'absolute', top: 0, left: 0, width: '100%', height: '100%' } as const;

const LABEL_HEIGHT = 48;
const LABEL_FONT_SIZE = 26;
const LABEL_OUTLINE = 2;
const LABEL_INSET = 16;

const CARD_FONT_SIZE = 32;

const MAIN = 'main';
const TAKEOVER = 'takeover';

type CardKind = BroadcastCard | 'empty';

const CARDS = {
  loading: { color: '#101010', text: 'Loading' },
  offline: { color: '#1a1a1a', text: 'Offline' },
  empty: { color: '#080808', text: undefined }
} satisfies Record<CardKind, CardLook>;

interface CardLook {
  color: string;
  text: string | undefined;
}

function holdOf(stream: BroadcastStream): PendingProps['hold'] {
  return stream.card === 'offline' ? 'none' : 'previous';
}

function placement([column, row, width, height]: SlotRect) {
  return {
    position: 'absolute',
    left: column * UNIT.width,
    top: row * UNIT.height,
    width: width * UNIT.width,
    height: height * UNIT.height
  } as const;
}

function scaleOf([, , width, height]: SlotRect): number {
  return Math.min(width, height) / 2;
}

const WHOLE: SlotRect = [0, 0, GRID_UNITS, GRID_UNITS];

export interface BroadcastProps {
  state: BroadcastState;
}

export const Broadcast: FC<BroadcastProps> = ({ state }) => {
  const live = state.takeover?.live ?? false;
  const grid = live ? [] : state.cameras;
  const takeover = state.takeover === null ? [] : [state.takeover];
  return (
    // vignette's targets put the active scene on program whenever they start following, so OBS never stays on the
    // empty scene its fresh collection begins with (apps/agent/core/src/output/obs/settings.ts).
    <Show id="broadcast" canvas={CANVAS} activeScene={live ? TAKEOVER : MAIN} mix={{ volumeDb: state.mix.volumeDb }}>
      <Frame id={CLOCK_SOURCE} of={Clock} params={{ timeZone: CLOCK_TIME_ZONE }} />
      <Scene id={MAIN}>
        <Layer id="background" style={FILL}>
          <Color color="#000000" />
        </Layer>
        {live ? null : <Grid state={state} />}
        <Sounds state={state} pictured={grid} prefix="sound" />
        <Overlay />
      </Scene>
      <Scene id={TAKEOVER}>
        <Layer id="background" style={FILL}>
          <Color color="#000000" />
        </Layer>
        {state.takeover === null ? null : <Takeover state={state} stream={state.takeover} />}
        <Sounds state={state} pictured={takeover} prefix="takeover-sound" />
        <Overlay />
      </Scene>
    </Show>
  );
};

function heardChannel(state: BroadcastState, streamId: string): AudioChannelInput {
  const channel = state.audio[streamId];
  if (channel === undefined) return { muted: state.mix.muted };
  const { volumeDb, syncOffsetMs } = channel;
  return { volumeDb, muted: channel.muted || state.mix.muted, syncOffsetMs };
}

function pictureChannel(state: BroadcastState, streamId: string): AudioChannelInput | false {
  return soundFrom(state.audio, streamId) === undefined ? heardChannel(state, streamId) : false;
}

interface SoundsProps {
  state: BroadcastState;
  pictured: readonly BroadcastStream[];
  prefix: string;
}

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
          size={CANVAS}
          video={false}
          audio={heardChannel(state, streamId)}
        />
      </Layer>
    );
  });
};

interface GridProps {
  state: BroadcastState;
}

const Grid: FC<GridProps> = ({ state }) => {
  const rects = layoutOf(state.slots);
  return rects.map((rect, index) => {
    const camera = state.cameras[index];
    if (camera === undefined) return <EmptySlot key={`empty-${String(index)}`} rect={rect} position={index + 1} />;
    return (
      <CameraSlot key={`slot-${String(index + 1)}`} state={state} camera={camera} rect={rect} position={index + 1} />
    );
  });
};

interface CameraSlotProps {
  state: BroadcastState;
  camera: BroadcastStream;
  rect: SlotRect;
  position: number;
}

const CameraSlot: FC<CameraSlotProps> = ({ state, camera, rect, position }) => {
  const slot = `slot-${String(position)}`;
  const id = `camera-${camera.streamId}`;
  const scale = scaleOf(rect);
  return (
    <Layer id={slot} style={placement(rect)}>
      <Card id={`${slot}-card`} kind={camera.card} scale={scale} />
      <Pending hold={holdOf(camera)}>
        <Layer id={id} style={FILL} fit="cover">
          <CtvStream
            id={id}
            organisationId={camera.organisationId}
            streamId={camera.streamId}
            exposureId={state.exposures?.[camera.streamId]}
            size={CANVAS}
            audio={pictureChannel(state, camera.streamId)}
          />
        </Layer>
      </Pending>
      <Label id={`${slot}-label`} text={camera.name} scale={scale} />
    </Layer>
  );
};

interface EmptySlotProps {
  rect: SlotRect;
  position: number;
}

const EmptySlot: FC<EmptySlotProps> = ({ rect, position }) => {
  return (
    <Layer id={`empty-${String(position)}`} style={placement(rect)}>
      <Card id={`empty-card-${String(position)}`} kind="empty" scale={scaleOf(rect)} />
    </Layer>
  );
};

interface TakeoverProps {
  state: BroadcastState;
  stream: BroadcastStream;
}

const Takeover: FC<TakeoverProps> = ({ state, stream }) => {
  const id = `takeover-${stream.streamId}`;
  return (
    <Layer id="takeover-slot" style={FILL}>
      <Card id="takeover-card" kind={stream.card} scale={scaleOf(WHOLE)} />
      <Pending hold={holdOf(stream)}>
        <Layer id={id} style={FILL} fit="contain">
          <CtvStream
            id={id}
            organisationId={stream.organisationId}
            streamId={stream.streamId}
            exposureId={state.exposures?.[stream.streamId]}
            size={CANVAS}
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
  scale: number;
}

const Label: FC<LabelProps> = ({ id, text, scale }) => {
  const inset = LABEL_INSET * scale;
  return (
    <Layer id={id} style={{ position: 'absolute', top: 0, left: inset, right: inset, height: LABEL_HEIGHT * scale }}>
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

const Overlay: FC = () => {
  return (
    <Layer id="clock" style={CLOCK_PLACEMENT}>
      <Use source={CLOCK_SOURCE} />
    </Layer>
  );
};
