import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // SKILL.md files are imported as text, the same as esbuild's "text" loader in build-bridge.mjs.
  plugins: [{
    name: 'markdown-as-text',
    enforce: 'pre',
    load(id) {
      const file = id.split('?')[0];
      if (!file.endsWith('.md')) return null;
      return `export default ${JSON.stringify(readFileSync(file, 'utf8'))};`;
    },
  }],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Several suites bundle/import large modules in beforeAll; on a slow
    // machine the 10s default hook timeout flakes whole files without any
    // assertion failing. 30s keeps the gate about correctness, not CPU.
    hookTimeout: 30_000,
    testTimeout: 30_000,
    coverage: {
      // Off for plain `npm test`; CI runs `vitest run --coverage` and the
      // thresholds below are the floor. Baseline measured 2026-12-15 over
      // the files the suite loads: lines 68.7, statements 61.5, functions
      // 55.6, branches 54.9. Thresholds sit a few points under that so
      // ordinary churn does not flake the gate, while a real coverage
      // regression (deleted tests, large untested module) fails. Ratchet
      // up as coverage grows; never lower to make a run pass.
      enabled: false,
      provider: 'v8',
      reporter: ['text-summary'],
      thresholds: {
        lines: 66,
        statements: 59,
        functions: 53,
        branches: 52,
      },
    },
  },
});
