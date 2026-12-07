import { createStore } from '@conservationtv/store';
import type { ConsumerNamespace } from './identifiers.ts';

/** The consumer whose token authenticated the exchange. */
export interface Consumer {
  namespace: ConsumerNamespace;
}

const ConsumerStore = createStore<Consumer>('consumer');
export const [withConsumer, useConsumer] = ConsumerStore;
