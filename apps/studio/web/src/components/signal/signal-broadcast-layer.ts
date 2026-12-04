import { createContext, use, type FC } from 'react';

import type { SignalBroadcast } from '@/components/signal/signal-system';

// What a page puts in a broadcast's card on the map, beyond what the view draws of it: actions at the end of its
// header, and a body under it (its show's layout, say). The view knows nothing of what they are, only where they go.
// With parts in place, the card's header is what's pressed and hovered for the broadcast, not the whole card, so what
// the body holds can be operated in place. <SignalBroadcastLayer> is in signal.tsx; this is what it and the map
// share.
//
//   <SignalBroadcastLayer actions={MyActions} body={MyBody}>
//     <SignalMapView />
//   </SignalBroadcastLayer>

export interface SignalBroadcastPartProps {
  broadcast: SignalBroadcast;
}

export interface SignalBroadcastParts {
  /** At the end of the card's header. */
  actions?: FC<SignalBroadcastPartProps>;
  /** Under the card's header, as wide as the card. */
  body?: FC<SignalBroadcastPartProps>;
}

export const SignalBroadcastLayerContext = createContext<SignalBroadcastParts | null>(null);

/** The page's parts for broadcast cards, if it has put any in. */
export function useSignalBroadcastLayer(): SignalBroadcastParts | null {
  return use(SignalBroadcastLayerContext);
}
