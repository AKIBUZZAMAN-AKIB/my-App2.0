import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const html = readFileSync(path.join(root, 'www/agent.html'), 'utf8');
const routing = readFileSync(path.join(root, 'tools/agent-html-src/78-routing.js'), 'utf8');
const oauth = readFileSync(path.join(root, 'tools/agent-html-src/74-oauth-providers.js'), 'utf8');

/** Extract a top-level function declaration by name (brace-matched). */
function extractFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let depth = 0;
  for (let i = src.indexOf(') {', start) + 2; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`function ${name} unterminated`);
}

const AGENT_PROVIDERS = [
  { id: 'auto', label: 'Free Router' },
  { id: 'openrouter', label: 'OpenRouter' },
  { id: 'kilo', label: 'Kilo' },
  { id: 'codex', label: 'OpenAI Codex' },
];

function loadHelpers() {
  const fn = new Function('AGENT_PROVIDERS',
    `${extractFn(html, 'currentSelection')}\n${extractFn(html, 'selectionLabel')}\n`
    + 'return { currentSelection, selectionLabel };');
  return fn(AGENT_PROVIDERS);
}

const settingsOf = (provider: string, model = '') => ({
  get: (k: string) => (k === 'provider' ? provider : model),
});

/** The real ChatRuntime.submit + image submitV2, run against a mock bridge. */
function loadSubmits(calls: any[]) {
  const bridge = {
    resumeSession: async (...args: any[]) => { calls.push(['resumeSession', ...args]); },
    followUp: async (...args: any[]) => { calls.push(['followUp', ...args]); },
    followUpWith: async (...args: any[]) => { calls.push(['followUpWith', ...args]); },
    sendMessage: async (...args: any[]) => { calls.push(['sendMessage', ...args]); },
    sendMessageWith: async (...args: any[]) => { calls.push(['sendMessageWith', ...args]); },
  };
  const { currentSelection } = loadHelpers();
  const submitStart = html.indexOf('  async submit(runtime, prompt) {');
  const submitEnd = html.indexOf('  /* ---------- threads ---------- */', submitStart);
  if (submitStart < 0 || submitEnd < 0) throw new Error('submit not found');
  const submitSrc = html.slice(submitStart, submitEnd).trim()
    .replace('async submit(runtime, prompt)', 'async function submit(runtime, prompt)');
  const v2Start = html.indexOf('ChatRuntime.prototype.submit = async function submitV2');
  const v2End = html.indexOf('/* ---------- real edit, regenerate and branch ---------- */', v2Start);
  if (v2Start < 0 || v2End < 0) throw new Error('submitV2 not found');
  const v2Src = html.slice(v2Start, v2End).trim().replace(/;$/, '')
    .replace('ChatRuntime.prototype.submit = ', 'const submitV2 = ');
  const fn = new Function('bridge', 'currentSelection', 'storage', 'titleFromPrompt',
    `${submitSrc}\n${v2Src}\nreturn { submit, submitV2 };`);
  return fn(bridge, currentSelection, { set: () => {} }, () => 'title');
}

function hostFor(provider: string, model = '') {
  return {
    settings: settingsOf(provider, model),
    items: new Map([['chat-1', { id: 'chat-1', title: 't', lastMessageAt: 0 }]]),
    titles: { 'chat-1': 't' },
    emit: () => {},
  };
}

describe('selection applies to the next message in an existing chat', () => {
  it('currentSelection sends pin/plain/group/auto exactly, auto model empty', () => {
    const { currentSelection } = loadHelpers();
    expect(currentSelection(settingsOf('pin:codex@acc-1/gpt-5-codex')))
      .toEqual({ provider: 'pin:codex@acc-1/gpt-5-codex', model: '' });
    expect(currentSelection(settingsOf('openrouter', 'chosen/model-x')))
      .toEqual({ provider: 'openrouter', model: 'chosen/model-x' });
    expect(currentSelection(settingsOf('group:cheapest', 'stale/model')))
      .toEqual({ provider: 'group:cheapest', model: '' });
    // Auto always clears the model so a stale stored route cannot revive.
    expect(currentSelection(settingsOf('auto', 'kilo-auto/free')))
      .toEqual({ provider: 'auto', model: '' });
  });

  it.each([
    ['pin:codex@acc-1/gpt-5-codex', '', 'pin:codex@acc-1/gpt-5-codex', ''],
    ['openrouter', 'chosen/model-x', 'openrouter', 'chosen/model-x'],
    ['group:cheapest', '', 'group:cheapest', ''],
    ['auto', 'kilo-auto/free', 'auto', ''],
  ])('existing session submit passes %s exactly (no Kilo fallback)', async (provider, model, sentProvider, sentModel) => {
    const calls: any[] = [];
    const { submit } = loadSubmits(calls);
    await submit.call(hostFor(provider, model), { id: 'chat-1', sessionReady: true }, 'hello');
    expect(calls).toEqual([
      ['resumeSession', 'chat-1', sentProvider, sentModel],
      ['followUp', 'hello'],
    ]);
    expect(JSON.stringify(calls)).not.toContain('kilo');
  });

  it('image submit path also passes the current selection', async () => {
    const calls: any[] = [];
    const { submitV2 } = loadSubmits(calls);
    const images = [{ type: 'image', mediaType: 'image/png', data: 'AA==' }];
    await submitV2.call(hostFor('pin:codex@acc-1/gpt-5-codex'),
      { id: 'chat-1', sessionReady: true, _outgoingImages: images }, 'look');
    expect(calls).toEqual([
      ['resumeSession', 'chat-1', 'pin:codex@acc-1/gpt-5-codex', ''],
      ['followUpWith', 'look', images],
    ]);
  });

  it('bridge.resumeSession forwards provider/model, empty model included; omission keeps stored route', async () => {
    const start = html.indexOf('  resumeSession(sessionKey, provider, model) {');
    const end = html.indexOf('  sendMessage({ prompt, sessionKey, provider, model })', start);
    if (start < 0 || end < 0) throw new Error('bridge.resumeSession not found');
    const method = html.slice(start, end).trim();
    const seen: any[] = [];
    const bridge = new Function('AGENT_ID', 'seen',
      `return { call: async (m, a) => { seen.push([m, a]); }, ${method} };`)('main', seen);
    await bridge.resumeSession('chat-1', 'auto', '');
    await bridge.resumeSession('chat-1');
    expect(seen).toEqual([
      ['resumeSession', { sessionKey: 'chat-1', agentId: 'main', provider: 'auto', model: '' }],
      ['resumeSession', { sessionKey: 'chat-1', agentId: 'main' }],
    ]);
  });

  it('composer label is provider · account · model / group, full title accessible', () => {
    const { selectionLabel } = loadHelpers();
    expect(selectionLabel('openrouter', 'chosen/model-x'))
      .toEqual({ label: 'OpenRouter · chosen/model-x', title: 'OpenRouter · chosen/model-x' });
    expect(selectionLabel('auto', ''))
      .toEqual({ label: 'Free Router · auto', title: 'Free Router · auto' });
    expect(selectionLabel('group:cheapest', '', { groupNames: { cheapest: 'Cheapest mix' } }))
      .toEqual({ label: 'Group · Cheapest mix', title: 'Group · Cheapest mix (group:cheapest)' });
    // Account label from cache when available.
    expect(selectionLabel('pin:codex@acc-1/gpt-5-codex', '',
      { accountLabels: { 'codex@acc-1': 'Work account' } }))
      .toEqual({ label: 'OpenAI Codex · Work account · gpt-5-codex',
        title: 'OpenAI Codex · Work account (acc-1) · gpt-5-codex' });
    // No cache: short id in the label, full id still in the title.
    const long = selectionLabel('pin:codex@account-1234567890abcdef/gpt-5-codex', '');
    expect(long.label).toBe('OpenAI Codex · account-… · gpt-5-codex');
    expect(long.title).toBe('OpenAI Codex · account-1234567890abcdef · gpt-5-codex');
  });

  it('chip clears on selection change, updates on fallback, toast says next message', () => {
    // Settings.set is the one place every selection change flows through.
    expect(html).toContain('window.__setRoutedModel(\'\')');
    expect(html).toContain('before.provider !== this.values.provider');
    // provider.fallback updates the routed chip, not just the message label.
    const fb = html.slice(html.indexOf("case 'provider.fallback':"));
    expect(fb.slice(0, 600)).toContain('window.__setRoutedModel(`${to} (fallback)`)');
    // Chip logic never truncates: full text in DOM, title and aria.
    expect(oauth).toContain("chip.textContent=model?('→ '+model):''");
    expect(oauth).toContain("'Last request went to '+model");
    const chipFn = oauth.slice(oauth.indexOf('window.__setRoutedModel'));
    expect(chipFn.slice(0, 700)).not.toContain('slice');
    expect(html).toContain('.routed-model-chip { max-width: 12rem; overflow: hidden; text-overflow: ellipsis;');
    // Toast wording: applies to next message, never "new chats only".
    expect(routing).toContain('selected. It applies to your next message.');
    expect(html).not.toContain('applies to new chats');
    expect(html).toContain('selected. It applies to your next message.');
    // Account labels are cached for the composer label.
    expect(routing).toContain('window.__routingAccountLabels = labels;');
  });
});
