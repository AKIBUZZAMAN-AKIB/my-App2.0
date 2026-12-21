import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const src = readFileSync(path.join(root, 'tools/agent-html-src/76-web-cookie-providers.js'), 'utf8');
const html = readFileSync(path.join(root, 'www/agent.html'), 'utf8');
const rust = readFileSync(path.join(root, 'plugins/native-agent/rust/native-agent-ffi/src/web_cookie_providers.rs'), 'utf8');

describe('web cookie providers', () => {
  it('lists all 37 OmniRoute web-cookie providers with how-to-get instructions', () => {
    for (const id of ['deepseek-web','chatgpt-web','chatgpt-web-codex','claude-web','gemini-web','grok-web','kimi-web','lmarena','zai-web','muse-spark-web','blackbox-web','doubao-web','perplexity-web','poe-web','venice-web','zenmux-free']) {
      expect(src).toContain(`"id": "${id}"`);
      expect(rust).toContain(`"${id}"`);
    }
    expect((src.match(/"id":/g) || []).length).toBe(37);
    expect(src).toContain('userToken');
    expect(src).toContain('may violate the provider terms');
    expect(src).toContain("'web_cookie'");
  });

  it('only providers with a real executor claim a ready chat route', () => {
    // DeepSeek + Batch A/B executors (10 total); the other 27 show a blocked reason.
    expect((src.match(/"ready": true/g) || []).length).toBe(10);
    expect(src).toContain('Blocked:');
    expect((src.match(/Blocked:/g) || []).length).toBeGreaterThanOrEqual(27);
    expect(rust).toContain('ExecutorReady');
    expect(rust).toContain('CredentialOnly');
  });

  it('ships in agent.html beside OAuth', () => {
    expect(html).toContain('Web Cookie providers');
    expect(html).toContain('web-cookie-open');
    expect(html).toContain('OAuth providers');
  });
});
