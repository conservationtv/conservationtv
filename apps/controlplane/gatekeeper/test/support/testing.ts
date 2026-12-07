import { fileURLToPath } from 'node:url';
export { grants } from '../../src/db/schema.ts';
export { exampleGrant } from './consumer.ts';
export { useDockerContext } from './database.ts';
export {
  connectTestDatabase,
  startWorker,
  CONSUMER_TOKEN,
  CONSUMER_NAMESPACE,
  MOQ_RELAY_TOKEN,
  MOQ_CLUSTER_TOKEN,
  RELAY_TOKEN,
  type TestDatabase
} from './harness.ts';

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
