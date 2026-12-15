import type { ComponentType } from 'react';
import { BroadcastIcon, ClockIcon, GlobeIcon, StackIcon } from '@phosphor-icons/react';
import { isLayerCompositionKey, LAYER_COMPOSITIONS, type LayerCompositionKey } from '@conservationtv/shows';

import type { ShowLayer } from '@/queries/shows';

// What each kind of layer looks like in a show's list: one for every composition in packages/shows' registry, which
// the type holds this to, so a composition added there is one added here; and one for a stream from elsewhere. A
// composition's params are read by its own schema, so a layer kept with params it no longer takes still lists.

/** How a kind of layer is shown in the list: its icon, and what a layer of it shows, in a few words. */
export interface LayerView {
  Icon: ComponentType;
  detail: (layer: ShowLayer) => string;
}

/** The host of a page's or a stream's address, or nothing for one that isn't one. */
function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).host : '';
}

/** A clock: its zone. */
const CLOCK_VIEW: LayerView = {
  Icon: ClockIcon,
  detail: layer => {
    const params = LAYER_COMPOSITIONS.clock.params.safeParse(layer.params);
    return params.success ? `Clock · ${params.data.timeZone}` : 'Clock';
  }
};

/** A web page: where it is. */
const WEB_VIEW: LayerView = {
  Icon: GlobeIcon,
  detail: layer => {
    const params = LAYER_COMPOSITIONS.web.params.safeParse(layer.params);
    return params.success ? `Web page · ${hostOf(params.data.url)}` : 'Web page';
  }
};

const COMPOSITION_VIEWS = {
  clock: CLOCK_VIEW,
  web: WEB_VIEW
} satisfies Record<LayerCompositionKey, LayerView>;

/** A vignette stream from elsewhere: where it comes from. */
const STREAM_VIEW: LayerView = {
  Icon: BroadcastIcon,
  detail: layer => `Vignette stream · ${hostOf(layer.url ?? '')}`
};

/** A layer of a composition this build doesn't know: added by a newer studio, say. */
const UNKNOWN_VIEW: LayerView = { Icon: StackIcon, detail: layer => layer.composition ?? 'Layer' };

/** How `layer` is shown in the list, by what it is. */
export function layerView(layer: ShowLayer): LayerView {
  if (layer.composition === null) return STREAM_VIEW;
  return isLayerCompositionKey(layer.composition) ? COMPOSITION_VIEWS[layer.composition] : UNKNOWN_VIEW;
}
