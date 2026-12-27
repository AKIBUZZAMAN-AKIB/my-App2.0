import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const src = readFileSync(path.join(root, 'tools/agent-html-src/78-routing.js'), 'utf8');
const panel = readFileSync(path.join(root, 'tools/agent-html-src/77-provider-panel.js'), 'utf8');
const html = readFileSync(path.join(root, 'www/agent.html'), 'utf8');

function load() {
  const fn = new Function('window', 'doc', 'h', 'openDialog', 'openPopover', 'menuItem',
    'icon', 'toast', 'bridge', 'AGENT_PROVIDERS', 'agentProvider', 'menuKeys', 'confirm',
    src + '; return Routing;');
  return fn({}, { querySelectorAll: () => [], querySelector: () => null },
    () => ({}), () => {}, () => {}, () => ({}), () => ({}), () => {},
    { available: false }, [], (id: string) => ({ id, label: id }), () => {}, () => true);
}

describe('auto-routing UI module', () => {
  it('talks to the engine routing channel with every action', () => {
    expect(src).toContain('https://routing.local/action');
    expect(src).toContain('__routing_action');
    for (const a of ['list-groups', 'create-group', 'update-group', 'delete-group',
      'reset-group', 'list-models', 'preview-route'])
      expect(src).toContain(a);
    for (const algo of ['cheapest', 'fastest', 'round-robin', 'least-used', 'fill-first', 'priority'])
      expect(src).toContain(algo);
  });

  it('price labels keep provenance and never call unknown free', () => {
    const api = load();
    expect(api.priceLabel({ inputPricePerMillionUsd: 0.5, outputPricePerMillionUsd: 1.5, priceSource: 'server' }))
      .toContain('price: server');
    expect(api.priceLabel({ inputPricePerMillionUsd: 0, outputPricePerMillionUsd: 0, priceSource: 'catalog' }))
      .toContain('Free');
    expect(api.priceLabel({})).toBe('Price unknown');
    expect(api.priceLabel({ isFree: true, priceSource: 'fallback' })).toContain('fallback');
    expect(api.priceLabel({ inputPricePerMillionUsd: 1 })).toContain('Partial price');
    expect(api.priceLabel({ priceSource: 'subscription' })).toContain('Included in plan');
    expect(api.priceLabel({ priceSource: 'web_cookie' })).toContain('no per-token price');
    expect(api.priceLabel({}, 'codex')).toContain('Included in plan');
    expect(api.priceLabel({}, 'claude-web')).toContain('Included in plan');
    expect(api.priceLabel({}, 'webllm')).toContain('Local');
    expect(api.priceLabel({ inputPricePerMillionUsd: 2, outputPricePerMillionUsd: 10,
      priceSource: 'list:Anthropic 2026-12-27' })).toContain('list:Anthropic');
  });

  it('capability chips and format families are honest tri-state', () => {
    const api = load();
    const chips = api.capChips('anthropic', { toolCalling: true, vision: false, contextLength: 200000 });
    expect(chips).toContain('tools');
    expect(chips).toContain('no vision');
    expect(chips).toContain('200k ctx');
    expect(chips).toContain('anthropic');
    expect(api.capChips('openrouter', {})).toContain('ctx unknown');
    expect(api.formatOf('claude-web', {})).toBe('web');
    expect(api.formatOf('gemini', {})).toBe('gemini');
    expect(api.formatOf('opencode_zen', { protocol: 'anthropic_messages' })).toBe('anthropic');
    expect(api.formatOf('openai', { protocol: 'openai_responses' })).toBe('openai');
  });

  it('model filters require reported capabilities', () => {
    const api = load();
    const m = { id: 'x/y', name: 'Y', toolCalling: true, contextLength: 128000 };
    const base = { query: '', tools: false, vision: false, reasoning: false, minContext: 0, format: '', provider: '' };
    expect(api.modelMatches('openrouter', m, { ...base, tools: true })).toBe(true);
    expect(api.modelMatches('openrouter', m, { ...base, vision: true })).toBe(false);
    expect(api.modelMatches('openrouter', m, { ...base, minContext: 200000 })).toBe(false);
    expect(api.modelMatches('openrouter', m, { ...base, provider: 'kilo' })).toBe(false);
    expect(api.modelMatches('openrouter', m, { ...base, query: 'x/y' })).toBe(true);
  });

  it('candidate why uses observed facts; pin/group strings round-trip', () => {
    const api = load();
    const why = api.candidateWhy({ inputPricePerMillionUsd: 0.1, outputPricePerMillionUsd: 0.4,
      priceSource: 'server', avgLatencyMs: 1200, successRate: 0.9, attempts: 10, coolingDown: true,
      cooldownUntil: 1893456000 }, 'cheapest');
    expect(why).toContain('90% ok of 10');
    expect(why).toContain('cooling down');
    expect(api.candidateWhy({}, 'cheapest')).toContain('latency unmeasured');
    expect(api.candidateWhy({}, 'cheapest')).toContain('no history yet');
    expect(api.pinString('openrouter', 'acc1', 'a/b')).toBe('pin:openrouter@acc1/a/b');
    expect(api.parseProviderString('pin:openrouter@acc1/a/b'))
      .toEqual({ kind: 'pin', provider: 'openrouter', accountId: 'acc1', model: 'a/b' });
    expect(api.parseProviderString('group:cheapest')).toEqual({ kind: 'group', id: 'cheapest' });
    expect(api.slugify('My Coding Mix!')).toBe('my-coding-mix');
    expect(api.groupSummary({ algorithm: 'cheapest', requirements: { tools: true }, members: [] }))
      .toContain('all connected pool');
  });

  it('panel, picker, preview and editor are wired into the shipped html', () => {
    expect(panel).toContain('__routing');
    expect(panel).toContain('panelSection');
    for (const s of ['Auto-routing groups', 'Route preview', 'Skipped, and why', 'Pin this',
      'All-connected pool', 'New routing group', 'Dynamic catalog', 'Price unknown'])
      expect(html).toContain(s);
    // Settings keeps group:/pin: provider strings; composer label shows them.
    expect(html).toContain('group:[a-z0-9_-]{1,64}');
    expect(html).toContain("label: 'Group · ' + name");
    expect(html).toContain('selectionLabel');
    // Every OAuth provider is a routable group member with a real label.
    const api = load();
    for (const id of ['gemini-cli','antigravity','agy','amazon-q','kiro','claude-code','cline',
      'clinepass','codebuddy-cn','codex','cursor','devin-cli','devin-desktop','github-copilot',
      'ghe-copilot','grok-build','kimi-coding','muse-code','openference','qoder','xai-oauth','zed-hosted'])
      expect(api.ROUTABLE).toContain(id);
    expect(src).not.toContain('OAuth-only ids have no chat route yet');
    expect(html).toContain("id: 'antigravity'");
    expect(html).toContain("id: 'codex'");
    expect(html).toContain('OAuth sign-in');
    // Live routed chip carries group/algorithm/account/model.
    expect(html).toContain('provider.routing_group');
    expect(html).toContain('__setRoutedModel(label)');
  });
});
