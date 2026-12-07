import { createStore } from '@conservationtv/store';
import type { services, Variables } from './config.ts';

export type Clock = () => number;

type Clients = Omit<ReturnType<typeof services>, 'close'>;

export interface Environment extends Clients {
  variables: Variables;
}

const EnvironmentStore = createStore<Environment>('environment');
export const [withEnvironment, useEnvironment] = EnvironmentStore;
