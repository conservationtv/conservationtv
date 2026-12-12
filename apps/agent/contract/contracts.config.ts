import { defineContracts } from '@conservationtv/versioned-api/contracts';

// The agent API is described in Rust (src/api.rs and src/types), beside the agent that serves it: `api-contracts
// generate` runs its generator, which writes contracts/openapi.json and operations.json (and inputs.json, the spec's
// defaults, for the Rust SDK). The snapshot and release commands freeze and check the bundle under contracts/snapshots/
// as vX.Y.Z, the version every API releases under together.
export default defineContracts({
  generator: { command: 'cargo', args: ['run', '--quiet', '--locked', '-p', 'ctv-agent-contract'] },
  // Until main has them here, the contracts were the TypeScript agent's, beside it.
  movedFrom: { document: '../core/contracts/openapi.json', snapshots: '../core/contracts/snapshots' }
});
