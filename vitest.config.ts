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
    coverage: { enabled: false },
  },
});
