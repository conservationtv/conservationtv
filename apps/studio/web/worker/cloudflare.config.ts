import { bindings, defineConfig } from 'cf/config';
import { z } from 'zod';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

const StackOutputsSchema = z.object({
  web: z.object({
    workerName: z.string(),
    apiUrl: z.url()
  })
});
type StackOutputs = z.output<typeof StackOutputsSchema>;
const stack: StackOutputs['web'] | undefined = process.env.STACK_OUTPUT_JSON
  ? StackOutputsSchema.parse(JSON.parse(process.env.STACK_OUTPUT_JSON)).web
  : undefined;

export default defineConfig({
  worker: {
    name: stack?.workerName ?? 'studio-web',
    compatibilityDate: '2026-09-25',
    entrypoint,
    assets: {
      htmlHandling: 'drop-trailing-slash',
      notFoundHandling: 'none',
      runWorkerFirst: ['/config.js']
    },
    env: {
      ASSETS: bindings.assets(),
      API_URL: bindings.text(stack?.apiUrl ?? process.env.API_URL ?? 'http://localhost:6421')
    }
  }
});
