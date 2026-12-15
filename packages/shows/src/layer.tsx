import type { FC, ReactElement } from 'react';
import { Scene, Show } from '@strangecyan/vignette';
import type { z } from 'zod';

import { canvasOf, type ShowOrientation } from './layouts.ts';

// What every one of a show's layers shares (docs/shows.md, "Layers"). A show is its base, the grid
// (broadcast.show.tsx), with its layers stacked over it, bottom first: each a vignette show of its own, composed by the
// show's object under the layer's ID and stacked by the output's agent in OBS and by the studio's stage. A layer is
// either one of the compositions in the registry (layers.ts), with its params, or a stream composed elsewhere, which
// this package never sees.
//
// A composition is only what it draws: `defineLayer` wraps it in what every layer is, so no composition restates it.
// That is the base's canvas, of the show's orientation, so the layers stack exactly; one scene, with no background, so
// whatever is under the layer shows through wherever it draws nothing; and the show's own level as its master bus, as
// it is every layer's.

/** A layer's one scene. */
const LAYER_SCENE = 'main';

/** Over the whole canvas: where a layer that draws a page across it places it. */
export const FILL = { position: 'absolute', top: 0, left: 0, width: '100%', height: '100%' } as const;

/** A JSON value, as a layer's params are kept. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

/** A JSON object: what a layer's params are kept as, and what every composition's params schema makes of them. */
export interface JsonObject {
  [key: string]: JsonValue;
}

/** The show's own mix. Its level is every layer's master; vignette's mix has no mute, so a layer mutes its own. */
export interface LayerMix {
  volumeDb: number;
  muted: boolean;
}

/** The show a layer is of: what every layer is composed with, beside its own params. */
export interface LayerShow {
  /** Its orientation: every layer is drawn at its canvas, the base's, so they stack exactly. */
  orientation: ShowOrientation;
  mix: LayerMix;
}

/** What a composition draws from: its params, and the show. */
export interface LayerDrawProps<Params> {
  params: Params;
  show: LayerShow;
}

/** A composition, as it is defined. */
export interface LayerDefinition<Schema extends z.ZodType<JsonObject>> {
  /** What a layer of it is called unless it is given a name. */
  name: string;
  /** What it draws, in a few words, for the API's description of it. */
  description: string;
  /**
   * Its params: what a layer of it is added with and kept with. The studio API checks them when the layer is added,
   * and every composition checks them again, so params kept from an older definition compose to nothing, not to junk.
   */
  params: Schema;
  /** What it draws, in the layer's scene: a pure function of its params and the show (no hooks, no timers). */
  Draw: FC<LayerDrawProps<z.output<Schema>>>;
}

/** A composition, as the registry keeps it. */
export interface LayerComposition<Schema extends z.ZodType<JsonObject> = z.ZodType<JsonObject>> {
  name: string;
  description: string;
  params: Schema;
  /** A layer of it as vignette's show, under the layer's ID, from its params as kept; none for any its schema refuses. */
  compose: (id: string, params: JsonObject, show: LayerShow) => ReactElement | undefined;
}

/** A composition, wrapped in what every layer is. */
export function defineLayer<Schema extends z.ZodType<JsonObject>>(
  definition: LayerDefinition<Schema>
): LayerComposition<Schema> {
  const { name, description, params, Draw } = definition;
  const compose = (id: string, kept: JsonObject, show: LayerShow) => {
    const parsed = params.safeParse(kept);
    if (!parsed.success) return undefined;
    return (
      <Show id={id} canvas={canvasOf(show.orientation)} activeScene={LAYER_SCENE} mix={{ volumeDb: show.mix.volumeDb }}>
        <Scene id={LAYER_SCENE}>
          <Draw params={parsed.data} show={show} />
        </Scene>
      </Show>
    );
  };
  return { name, description, params, compose };
}
