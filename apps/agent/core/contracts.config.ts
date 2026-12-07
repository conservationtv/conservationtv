import { defineContracts } from '@conservationtv/versioned-api/contracts';
import app, { operationRouter } from './src/api/app.ts';
import { specOptions } from './src/api/openapi.ts';
import * as schemas from './src/api/schemas.ts';

export default defineContracts({
  app,
  router: operationRouter,
  spec: specOptions,
  schemas,
  source: { dir: 'src/api' }
});
