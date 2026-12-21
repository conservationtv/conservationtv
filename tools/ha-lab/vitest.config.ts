import { defineConfig } from 'vitest/config';

// Experiments, not unit tests: one at a time against the one lab, each trial minutes long. A failed expectation is a
// place the system falls flat; the measurements are in results/<run>/trials.jsonl either way.
export default defineConfig({
  test: {
    include: ['experiments/**/*.test.ts'],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 4 * 3600_000,
    hookTimeout: 600_000,
    bail: 0
  }
});
