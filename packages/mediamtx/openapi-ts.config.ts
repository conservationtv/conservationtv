import { defineConfig, type UserConfig } from '@hey-api/openapi-ts';

const config: UserConfig = {
  input: './spec/config.json',
  output: { path: './src/generated', module: { extension: '.js' } },
  plugins: ['@hey-api/typescript', { name: 'zod', metadata: true, case: 'PascalCase', definitions: '{{name}}Schema' }]
};

const api: UserConfig = {
  input: './spec/api.json',
  output: { path: './src/generated/api', module: { extension: '.js' } },
  plugins: [
    '@hey-api/typescript',
    '@hey-api/client-fetch',
    {
      name: '@hey-api/sdk',
      paramsStructure: 'flat',
      operations: { strategy: 'single', containerName: 'MediamtxApi', methods: 'instance' }
    }
  ]
};

export default defineConfig([config, api]);
