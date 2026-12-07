import { createRequire } from 'node:module';
import { defineConfig } from '@hey-api/openapi-ts';
import { readOperations } from '@conservationtv/versioned-api/codegen';
import { incurBuilder } from '@conservationtv/versioned-api/codegen/cli';
import { minimumVersions } from '@conservationtv/studio-sdk/minimum-versions';

const spec = createRequire(import.meta.url).resolve('@conservationtv/studio-api/openapi.json');

export default defineConfig({
  input: spec,
  output: { path: './src/generated', module: { extension: '.js' }, entryFile: false },
  plugins: [
    incurBuilder({ clientPackage: '@conservationtv/studio-sdk', operations: readOperations(spec, { minimumVersions }) })
  ]
});
