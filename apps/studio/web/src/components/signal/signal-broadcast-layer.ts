import { createContext, use, type FC } from 'react';

import type { SignalBroadcast } from '@/components/signal/signal-system';

export interface SignalBroadcastPartProps {
  broadcast: SignalBroadcast;
}

export interface SignalBroadcastParts {
  actions?: FC<SignalBroadcastPartProps>;
  body?: FC<SignalBroadcastPartProps>;
}

export const SignalBroadcastLayerContext = createContext<SignalBroadcastParts | null>(null);

export function useSignalBroadcastLayer(): SignalBroadcastParts | null {
  return use(SignalBroadcastLayerContext);
}
