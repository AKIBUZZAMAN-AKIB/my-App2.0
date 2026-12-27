import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const read = (f: string) => readFileSync(path.join(root, f), 'utf8');
const accounts = read('tools/agent-html-src/73-multi-accounts.js');
const oauth = read('tools/agent-html-src/74-oauth-providers.js');
const cookie = read('tools/agent-html-src/76-web-cookie-providers.js');
const panel = read('tools/agent-html-src/77-provider-panel.js');
const routing = read('tools/agent-html-src/78-routing.js');
const html = read('www/agent.html');

const stubH = () => ({});
function loadModule(src: string, ret: string, extra: Record<string, unknown> = {}) {
  const names = ['window', 'doc', 'h', 'openDialog', 'openPopover', 'menuItem', 'icon',
    'toast', 'bridge', 'AGENT_PROVIDERS', 'agentProvider', 'menuKeys', 'redactSecrets',
    'MultiAccounts', 'confirmDialog', 'makeSortable', 'moveItem'];
  const values: Record<string, unknown> = {
    window: {}, doc: { querySelectorAll: () => [], querySelector: () => null, addEventListener: () => {} },
    h: stubH, openDialog: () => ({ close: () => {} }), openPopover: () => {},
    menuItem: stubH, icon: stubH, toast: () => {},
    bridge: { available: false, getAuthStatus: async () => ({}) },
    AGENT_PROVIDERS: [], agentProvider: (id: string) => ({ id, label: id, mark: '?' }),
    menuKeys: () => {}, redactSecrets: (s: string) => s,
    MultiAccounts: { render: stubH, cmd: async () => ({}), nextLabel: (n: number) => 'Account ' + (n + 1) },
    confirmDialog: () => {}, makeSortable: () => {}, moveItem: (a: unknown[]) => a,
    ...extra,
  };
  const fn = new Function(...names, src + '; return ' + ret + ';');
  return fn(...names.map((n) => values[n]));
}

describe('batch 2: Settings > Providers single home', () => {
  it('counts OAuth 22 and Web Cookie 10, all in the brand list', () => {
    const oauthApi = loadModule(oauth, 'OAuthProviders');
    const cookieApi = loadModule(cookie, 'WebCookieProviders');
    expect(oauthApi.LIST).toHaveLength(22);
    expect(cookieApi.LIST).toHaveLength(10);
    const win: Record<string, unknown> = {
      __oauthProviders: oauthApi, __webCookieProviders: cookieApi,
    };
    const providers = [
      { id: 'auto', label: 'Free Router', mark: 'FR', needsKey: false },
      { id: 'anthropic', label: 'Anthropic', mark: 'A', needsKey: true },
      { id: 'openai', label: 'OpenAI', mark: 'O', needsKey: true },
      { id: 'custom', label: 'Custom provider', mark: 'C', needsKey: true },
      { id: 'webllm', label: 'WebLLM (on device)', mark: 'W', needsKey: false, local: true },
      { id: 'claude-code', label: 'Claude Code', mark: 'CC', needsKey: true, oauth: true },
      { id: 'claude-web', label: 'Claude Web', mark: 'CW', needsKey: true, web: true },
    ];
    const panelApi = loadModule(panel, 'ProviderPanel',
      { window: win, AGENT_PROVIDERS: providers });
    const all = panelApi.entries();
    // 5 api/free/custom/local + DeepSeek alias + 22 OAuth + 10 Web Cookie.
    expect(all).toHaveLength(38);
    const claude = panelApi.groupEntries(all, 'All', 'claude', new Set());
    expect(claude.groups.map((g: { brand: string }) => g.brand)).toContain('Claude (Anthropic)');
    expect(claude.shown.map((e: { method: string }) => e.method).sort())
      .toEqual(['API key', 'OAuth', 'Web Cookie']);
    const connected = panelApi.groupEntries(all, 'Connected', '', new Set(['openai', 'codex']));
    expect(connected.shown.map((e: { id: string }) => e.id).sort()).toEqual(['codex', 'openai']);
    expect(panelApi.groupEntries(all, 'All', '', new Set()).groups[0].brand).toBe('Free Router');
    expect(panelApi.selectionKind('auto')).toContain('Free Router');
    expect(panelApi.selectionKind('group:cheapest')).toBe('Routing group');
    expect(panelApi.selectionKind('pin:openai@a1/gpt-5')).toContain('Pinned');
  });

  it('sidebar and picker footer open Settings, detail has Connect + Accounts inline', () => {
    expect(panel).toContain("appRef.openSettings('providers')");
    expect(panel).toContain('provider-current-card');
    expect(panel).toContain('panelSection');
    expect(panel).toContain('MultiAccounts.render(id, onAddAccount)');
    expect(panel).toContain('renderForm(entry.ref');
    expect(panel).toContain('Save key as new account');
    expect(panel).toContain("'Reconnect'");
    expect(routing).toContain("label: 'Manage providers…'");
    expect(routing).not.toContain('__providerPanel?.open()');
    expect(html).toContain('__providerPanel?.settingsSection');
  });
});

describe('batch 2: model picker sheet', () => {
  it('Auto | Groups | Models tabs with Provider > Account > Model drill-down', () => {
    for (const s of ["['auto', 'Auto']", "['groups', 'Groups']", "['models', 'Models']",
      'Any account (rotate)', '(disabled)', '+ Add account', 'Enable account',
      'Search provider, account or model', 'Favourites', 'Recent', 'Clear',
      'routing-picker-tab', 'choice-chip'])
      expect(routing).toContain(s);
    for (const chip of ["toggle('tools', 'Tools')", "toggle('vision', 'Vision')",
      "toggle('reasoning', 'Reasoning')", "toggle('free', 'Free')", 'Any ctx', 'Any format'])
      expect(routing).toContain(chip);
    expect(routing).toContain('pinString(pick.provider, pick.accountId, pick.model)');
  });

  it('group editor: save closes its own dialog, validation, member sheets, clone', () => {
    expect(routing).toContain('dialog = openDialog');
    expect(routing).toContain('if (dialog) dialog.close()');
    expect(routing).not.toContain("[data-close]");
    expect(routing).toContain('validateGroupDraft');
    expect(routing).toContain('choiceSheet(provBtn');
    expect(routing).toContain('choiceSheet(acctBtn');
    expect(routing).toContain('choiceSheet(modelBtn');
    expect(routing).toContain('Move member up');
    expect(routing).toContain('Clone group');
    expect(routing).toContain('Edit / rename');
    expect(routing).toContain('Preview route');
  });

  it('validateGroupDraft and cloneDraft mirror engine rules', () => {
    const api = loadModule(routing, 'Routing');
    const base = { id: 'mix', name: 'Mix', algorithm: 'cheapest', pool: true,
      members: [], requirements: { tools: true }, isNew: true };
    expect(api.validateGroupDraft(base, [])).toBe('');
    expect(api.validateGroupDraft({ ...base, name: ' ' }, [])).toContain('name');
    expect(api.validateGroupDraft({ ...base, id: 'Bad Id!' }, [])).toContain('Group id');
    expect(api.validateGroupDraft(base, ['mix'])).toContain('already exists');
    expect(api.validateGroupDraft({ ...base, pool: false, members: [] }, []))
      .toContain('at least one member');
    expect(api.validateGroupDraft({ ...base, pool: false,
      members: [{ provider: 'nope', priority: 0 }] }, [])).toContain('not a chat-routable');
    expect(api.validateGroupDraft({ ...base, pool: false,
      members: [{ provider: 'openai', priority: 1.5 }] }, [])).toContain('whole number');
    const clone = api.cloneDraft(
      { id: 'cheapest', name: 'Cheapest', builtin: true, algorithm: 'cheapest',
        members: [], requirements: { tools: true }, enabled: true },
      ['cheapest', 'cheapest-copy']);
    expect(clone.id).toBe('cheapest-copy-2');
    expect(clone.builtin).toBe(false);
    expect(clone.name).toBe('Cheapest copy');
  });

  it('stale caches invalidate after connect/account/key changes', () => {
    expect(routing).toContain('function invalidate(provider)');
    expect(routing).toContain("doc.addEventListener('providers-changed'");
    expect(routing).toContain('patch.auth');
    expect(accounts).toContain('__routing?.invalidate');
    expect(oauth).toContain("MultiAccounts.announce(p.id,'connect')");
    expect(cookie).toContain("announce(p, 'connect')");
  });
});

describe('batch 2: add-account naming and Antigravity honesty', () => {
  it('OAuth name field comes before the browser and is the saved label', () => {
    expect(oauth.indexOf('provider-account-name'))
      .toBeLessThan(oauth.indexOf('await openBrowser(u.toString(),s)'));
    expect(oauth).toContain('__account_label:labelOf(s,opts)');
    expect(oauth).toContain('if(!opts.add)start.click()');
    expect(oauth).toContain('ANTIGRAVITY_NOTE');
    expect(oauth).toContain('cannot be changed to this app');
    expect(oauth).toContain('1071006060591-tmhssin2h21lcre235vtolojh4g403ep');
    expect(oauth).toContain('http://localhost:51121/oauth-callback');
    expect(panel).toContain('ANTIGRAVITY_NOTE');
  });

  it('Web Cookie name field is first, before Open site, and labels the account', () => {
    expect(cookie.indexOf('provider-account-name'))
      .toBeLessThan(cookie.indexOf("'Open site'"));
    expect(cookie).toContain('renderForm');
    expect(cookie).toContain('label: labelOf()');
    expect(cookie).toContain('Name the new account first');
  });

  it('success page attempts auto-close with a return deep link and fallback', () => {
    const android = read('plugins/custom-native/android/src/main/java/dev/nativekit/custom/NativeKitCustomPlugin.java');
    const ios = read('plugins/custom-native/ios/Sources/NativeKitCustomPlugin/NativeKitCustomPlugin.swift');
    const manifest = read('android/app/src/main/AndroidManifest.xml');
    for (const src of [android, ios]) {
      expect(src).toContain('window.close()');
      expect(src).toContain('myapp://oauth-return');
      expect(src).toContain('Return to the app');
      expect(src).toContain('If this tab stays open');
    }
    expect(manifest).toContain('android:scheme="myapp"');
    expect(manifest).toContain('android:host="oauth-return"');
  });

  it('final review fixes: add-account never overwrites, caches survive group edits', () => {
    // Web-cookie add mode hides the replace-active Save and Remove.
    expect(cookie).toContain('save.hidden = true');
    expect(cookie).toContain('remove.hidden = true');
    expect(cookie).toContain("action !== 'disconnect'");
    // Group action dispatches before caching, so its own invalidate
    // listener cannot wipe the fresh group list.
    const ga = routing.slice(routing.indexOf('async function groupAction'));
    expect(ga.indexOf('dispatchEvent')).toBeLessThan(ga.indexOf('groupsCache ='));
    // Recent/favourite and typed-model picks refuse disabled/deleted accounts.
    expect(routing).toContain('That account no longer exists');
    expect(routing).toContain('selectedAccount && !selectedAccount.enabled');
    // OAuth detail prefills the next account name after a finished sign-in.
    expect(panel).toContain("e.detail?.action === 'connect'");
    for (const src of [cookie, panel, routing]) expect(html).toContain(src.trim().slice(0, 200));
  });

  it('no native select/prompt/confirm in the Batch 2 modules', () => {
    for (const src of [accounts, oauth, cookie, panel, routing]) {
      expect(src).not.toContain("h('select'");
      expect(src).not.toContain('prompt(');
      expect(src).not.toMatch(/(^|[^a-zA-Z])confirm\(/);
    }
  });
});
