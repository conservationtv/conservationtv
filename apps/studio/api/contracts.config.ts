import { defineContracts } from '@conservationtv/versioned-api/contracts';
import app, { operationRouter } from './src/app.ts';
import { specOptions } from './src/openapi.ts';
import * as schemas from './src/schemas.ts';

export default defineContracts({ app, router: operationRouter, spec: specOptions, schemas });
