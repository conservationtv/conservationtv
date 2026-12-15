import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig, type UserConfig } from '@hey-api/openapi-ts';
import { CURRENT, InputSchemasSchema, readOperations, rustManifest } from '@conservationtv/versioned-api/codegen';
import { minimumVersions } from '@conservationtv/agent-sdk/minimum-versions';

// Writes .generate: the manifests the Rust generator (packages/versioned-api/rust/codegen) renders src/generated from.
// The jobs mirror the TypeScript SDK's (../sdk/openapi-ts.config.ts), with the same oldest versions kept: one for the
// current spec's versionless operations, and one per frozen operation contract. `pnpm generate` runs both steps.
const require = createRequire(import.meta.url);
const spec = require.resolve('@conservationtv/agent-contract/openapi.json');

const operations = readOperations(spec, { minimumVersions });
const snapshots = Map.groupBy(
  operations.versioned.filter(operation => operation.source !== CURRENT),
  operation => operation.source
);

const generate = new URL('./.generate/', import.meta.url);
rmSync(generate, { recursive: true, force: true });
mkdirSync(generate);
// The Client's operation tree: the current spec's order, and which source each version is generated from.
writeFileSync(
  new URL('operations.json', generate),
  `${JSON.stringify(
    {
      order: operations.order,
      versioned: operations.versioned.map(({ operationId, version, source }) => ({ operationId, version, source })),
      versionless: operations.versionless.map(({ operationId }) => ({ operationId }))
    },
    null,
    2
  )}\n`
);

// The Rust agent's runtimes take their specs as `system.spec`'s types, from the studio's configuration or a spec file
// written by hand, so its response is also read as input: with the defaults each key's spec has. The agent contract
// writes that input side beside its bundle (apps/agent/contract: `SystemSpecV3`, on its input side).
const inputSchemas = InputSchemasSchema.parse(
  JSON.parse(readFileSync(require.resolve('@conservationtv/agent-contract/inputs.json'), 'utf8'))
);

const job = (source: string, input: UserConfig['input'], keys: string[]): UserConfig => ({
  input,
  // Hey API needs an output folder; nothing the Rust SDK uses is written there.
  output: { path: `./.generate/hey-api/${source}` },
  parser: { filters: { operations: { include: keys } } },
  plugins: [rustManifest({ source, file: `./.generate/manifests/${source}.json`, inputSchemas })]
});

export default defineConfig([
  job(
    CURRENT,
    spec,
    operations.versionless.map(operation => operation.key)
  ),
  ...[...snapshots].map(([source, defined]) =>
    job(
      source,
      { path: defined[0]!.document },
      defined.map(operation => operation.key)
    )
  )
]);
