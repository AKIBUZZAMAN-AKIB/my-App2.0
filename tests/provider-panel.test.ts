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
    expect(src).toContain('refreshFromNative');
    expect(src).toContain('statusLabel');
    expect(src).toContain('MultiAccounts.render');
    expect(src).toContain('in model picker');
    // OAuth/Web Cookie rows are in the model picker too, without duplicating
    // the AGENT_PROVIDERS rows that now carry them into settings/picker.
    expect(src).toContain('picker: true');
    expect(src).toContain('if (p.oauth || p.web) continue;');
    expect(html).toContain("oauth: true");
    expect(html).toContain("web: true");
  });

  it('is the Settings > Providers single home, not a duplicate dialog', () => {
    expect(src).toContain('settingsSection');
    expect(src).toContain('Current selection');
    expect(src).toContain('panelSection');
    expect(src).toContain('makeSortable');
    expect(src).toContain('Reorder API providers');
    expect(src).toContain("appRef.openSettings('providers')");
    expect(src).not.toContain("openDialog({ title: 'Providers'");
    expect(html).toContain('__providerPanel?.settingsSection');
    expect(html).toContain('providerDetail');
  });

  it('replaces separate sidebar buttons with one Providers button', () => {
    expect(src).toContain("'.oauth-open'");
    expect(src).toContain("'.web-cookie-open'");
    expect(src).toContain('providers-open');
    expect(html).toContain('provider-panel');
    expect(html).toContain('Every provider in one place');
  });
});
