import type { FC } from 'react';
import { Browser, Layer, Scene, Show } from '@strangecyan/vignette';

// A show's web layer (docs/shows.md): a page someone else makes, such as an overlay from Pogly or StreamElements, over
// the whole canvas and over whatever is under it in the show's layers. vignette's `<Browser>` is a transparent browser
// source in OBS and a sandboxed iframe in a browser, so the page shows only what it draws itself.
//
// Its sound, such as an alert's, is heard through the show's mix: the show's level is its master bus, and muting the
// show mutes it. Like every show it is a pure function of its state (the lint rules for `*.show.tsx` refuse hooks and
// timers).

/** The layer's frame: every layer's, so they stack exactly. */
const CANVAS = { width: 1920, height: 1080 };

const FILL = { position: 'absolute', top: 0, left: 0, width: '100%', height: '100%' } as const;

/** The show's own mix, which a web layer is heard through. */
export interface WebLayerMix {
  volumeDb: number;
  muted: boolean;
}

/** What a web layer is composed from. */
export interface WebLayerState {
  /** The page's `https:` (or `http:`) URL. */
  url: string;
  /** The show's own mix. */
  mix: WebLayerMix;
}

export interface WebLayerProps {
  /** The layer's ID: vignette's show ID, so its resources in OBS are its own (`vignette/<id>/…`). */
  id: string;
  state: WebLayerState;
}

/** The page over the whole canvas, for the layers under it to show through wherever it draws nothing. */
export const WebLayer: FC<WebLayerProps> = ({ id, state }) => {
  return (
    <Show id={id} canvas={CANVAS} activeScene="main" mix={{ volumeDb: state.mix.volumeDb }}>
      <Scene id="main">
        <Layer id="page" style={FILL}>
          <Browser id="page" url={state.url} audio={{ muted: state.mix.muted }} />
        </Layer>
      </Scene>
    </Show>
  );
};
