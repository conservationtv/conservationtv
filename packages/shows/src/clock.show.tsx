import type { FC } from 'react';
import { Frame, Layer, Scene, Show } from '@strangecyan/vignette';

import { Clock } from './clock.frame.tsx';

// A show's clock layer (docs/shows.md): the time in a zone, in the top right corner, over whatever is under it in the
// show's layers. It draws nothing else, so the layers under it show through: one scene, `main`, with no background.
//
// Each of a show's layers is a vignette show of its own, stacked by the output's agent in OBS and by the studio's stage
// in a browser, so each is composed under its layer's ID. Like every show it is a pure function of its state (the lint
// rules for `*.show.tsx` refuse hooks and timers); the clock keeps time in its own page.

/** The layer's frame: every layer's, so they stack exactly. */
const CANVAS = { width: 1920, height: 1080 };

/**
 * Where the clock's page sits: over the whole canvas, as vignette lays a frame out at its layer's size and the page
 * puts the time in its own top right corner (clock.frame.tsx).
 */
const CLOCK_PLACEMENT = { position: 'absolute', top: 0, left: 0, width: '100%', height: '100%' } as const;

/** What a clock layer is composed from. */
export interface ClockLayerState {
  /** The IANA zone it reads, such as `America/Chicago`. */
  timeZone: string;
}

export interface ClockLayerProps {
  /** The layer's ID: vignette's show ID, so its resources in OBS are its own (`vignette/<id>/…`). */
  id: string;
  state: ClockLayerState;
}

/** The clock, on nothing, for the layers under it to show through. */
export const ClockLayer: FC<ClockLayerProps> = ({ id, state }) => {
  return (
    <Show id={id} canvas={CANVAS} activeScene="main">
      <Scene id="main">
        <Layer id="clock" style={CLOCK_PLACEMENT}>
          <Frame id="clock" of={Clock} params={{ timeZone: state.timeZone }} />
        </Layer>
      </Scene>
    </Show>
  );
};
