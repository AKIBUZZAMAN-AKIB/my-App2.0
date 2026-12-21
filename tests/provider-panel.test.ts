import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const src = readFileSync(path.join(root, 'tools/agent-html-src/77-provider-panel.js'), 'utf8');
const html = readFileSync(path.join(root, 'www/agent.html'), 'utf8');

describe('unified provider panel', () => {
  it('groups same provider methods together with clear labels', () => {
    for (const brand of ['Claude (Anthropic)', 'Google Gemini', 'DeepSeek', 'Kimi', 'xAI Grok', 'GitHub', 'Free Router'])
      expect(src).toContain(brand);
    for (const method of ['API key', 'OAuth', 'Web Cookie', 'Custom', 'Free'])
      expect(src).toContain(method);
    expect(src).toContain('DeepSeek API key (via Custom provider)');
  });

  it('includes all sources with search, filter, connected status and accounts', () => {
    expect(src).toContain('AGENT_PROVIDERS');
    expect(src).toContain('__oauthProviders');
    expect(src).toContain('__webCookieProviders');
    expect(src).toContain('Search providers');
    expect(src).toContain("'Connected'");
    expect(src).toContain('getAuthStatus');
    expect(src).toContain('MultiAccounts.open');
    expect(src).toContain('in model picker');
  });

  it('replaces separate sidebar buttons with one Providers button', () => {
    expect(src).toContain("'.oauth-open'");
    expect(src).toContain("'.web-cookie-open'");
    expect(src).toContain('providers-open');
    expect(html).toContain('provider-panel');
    expect(html).toContain('Every provider in one place');
  });
});
