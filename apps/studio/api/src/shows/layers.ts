import { layerComposition } from '@conservationtv/shows';
import type { Settings } from '../topology/settings.ts';

// A show's layers (docs/shows.md, "Layers"): what is stacked over its base, the grid. A layer is one of packages/shows'
// compositions with its params, composed by the show's object (src/shows/host.tsx), or a vignette stream composed
// elsewhere, at its URL. Which compositions there are, and what params each takes, is the registry's
// (packages/shows/src/layers.ts): this API checks a new layer's params against its composition's schema, and keeps
// what that schema makes of them.
//
// The registry's schemas are its own package's zod, which may not be this API's, so they are only ever called here,
// never nested in this API's schemas.

/** Something wrong with a layer's params: where, under `params`, and what. */
export interface LayerParamsIssue {
  path: PropertyKey[];
  message: string;
}

/** Params a composition's schema took, as it makes them. */
export interface TakenLayerParams {
  ok: true;
  params: Settings;
}

/** Params a composition's schema refused, or a composition that isn't there. */
export interface RefusedLayerParams {
  ok: false;
  issues: LayerParamsIssue[];
}

/** Check `params` against the composition `key` names: a composition that isn't there is an issue of its own. */
export function checkLayerParams(key: string, params: Settings): TakenLayerParams | RefusedLayerParams {
  const composition = layerComposition(key);
  if (composition === undefined) return { ok: false, issues: [{ path: [], message: `No composition \`${key}\`` }] };
  const parsed = composition.params.safeParse(params);
  if (parsed.success) return { ok: true, params: parsed.data };
  const issues = parsed.error.issues.map(issue => ({ path: issue.path, message: issue.message }));
  return { ok: false, issues };
}

/** What a layer from elsewhere is called unless it is given a name. */
export const STREAM_LAYER_NAME = 'Vignette stream';
