// What a show's layers can be (docs/shows.md). A show is its layers, bottom first, each a vignette stream of its own:
// those this API composes, each under its layer's ID (src/shows/host.tsx), and streams composed elsewhere, followed at
// their own URL.
//
//   grid      the lineup, its layout and its takeover (packages/shows' Broadcast): at most one per show;
//   clock     the time in a zone, in the top right corner;
//   web       a page over the whole canvas, such as an overlay from Pogly or StreamElements;
//   vignette  someone else's vignette stream, at its URL.

export const LAYER_KINDS = ['grid', 'clock', 'web', 'vignette'] as const;
export type LayerKind = (typeof LAYER_KINDS)[number];

/** The kinds this API composes: every kind but a stream from elsewhere. */
export const COMPOSED_LAYER_KINDS = ['grid', 'clock', 'web'] as const;
export type ComposedLayerKind = (typeof COMPOSED_LAYER_KINDS)[number];

/** The zone a clock reads unless it is given another: Central Time, as the broadcast's clock always read. */
export const DEFAULT_TIME_ZONE = 'America/Chicago';

/** Whether a layer of this kind is composed here, rather than followed at its own URL. */
export function isComposedLayer(kind: LayerKind): kind is ComposedLayerKind {
  return kind !== 'vignette';
}
