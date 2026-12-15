import type { z } from 'zod';

import { ClockLayer } from './clock.show.tsx';
import type { LayerComposition } from './layer.tsx';
import { WebLayer } from './web.show.tsx';

// Every composition a show's layer can be (layer.tsx), by its key: what the studio API keeps in a layer's
// `composition`, with its params. Adding one here is all a new kind of layer needs on the API's side: it checks a new
// layer's params against the composition's schema, and the show's object composes it. The studio web app gives each
// one its own parts, to add one and to show what it is.

export const LAYER_COMPOSITIONS = {
  clock: ClockLayer,
  web: WebLayer
} as const satisfies Record<string, LayerComposition>;

export type LayerCompositionKey = keyof typeof LAYER_COMPOSITIONS;

/** Every composition's key. */
export const LAYER_COMPOSITION_KEYS = compositionKeys();

/** The registry's keys, as a non-empty tuple, which is what an enum of them is made from. */
function compositionKeys(): [LayerCompositionKey, ...LayerCompositionKey[]] {
  // SAFETY: the keys of a literal object with entries, every one of them a key of its type.
  return Object.keys(LAYER_COMPOSITIONS) as [LayerCompositionKey, ...LayerCompositionKey[]];
}

/** A composition's params, as a layer of it keeps them. */
export type LayerParams<Key extends LayerCompositionKey> = z.output<(typeof LAYER_COMPOSITIONS)[Key]['params']>;

/** A composition's params, as a layer of it is added with them. */
export type LayerParamsInput<Key extends LayerCompositionKey> = z.input<(typeof LAYER_COMPOSITIONS)[Key]['params']>;

/** Whether `key` names a composition. */
export function isLayerCompositionKey(key: string): key is LayerCompositionKey {
  return Object.hasOwn(LAYER_COMPOSITIONS, key);
}

/** The composition `key` names, if any: a layer kept with a key no longer here composes to nothing. */
export function layerComposition(key: string): LayerComposition | undefined {
  return isLayerCompositionKey(key) ? LAYER_COMPOSITIONS[key] : undefined;
}
