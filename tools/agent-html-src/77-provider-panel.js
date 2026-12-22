/* Unified provider panel: every provider in ONE place, grouped by brand
   so the same provider's different connect methods sit together and are
   clearly labelled (API key / OAuth / Web Cookie / Custom / Free).
   Existing flows are reused as-is: API key + Custom + Free Router open the
   Settings detail, OAuth uses OAuthProviders.connect, Web Cookie uses
   WebCookieProviders.connect, accounts use MultiAccounts. */
const ProviderPanel = (() => {
  let appRef = null;
  const parse = (r) => { try { return typeof r === 'string' ? JSON.parse(r) : r; } catch { return {}; } };
  // Brand for each provider id, so methods of one provider group together.
  const BRAND = {
    auto: 'Free Router', webllm: 'On device', custom: 'Custom',
    anthropic: 'Claude (Anthropic)', 'claude-code': 'Claude (Anthropic)', 'claude-web': 'Claude (Anthropic)',
    openai: 'OpenAI', codex: 'OpenAI',
    gemini: 'Google Gemini', 'gemini-cli': 'Google Gemini', 'gemini-web': 'Google Gemini',
    antigravity: 'Google Antigravity', agy: 'Google Antigravity',
    'deepseek-web': 'DeepSeek',
    'kimi-coding': 'Kimi', 'kimi-web': 'Kimi',
    'grok-build': 'xAI Grok', 'xai-oauth': 'xAI Grok',
    'github-copilot': 'GitHub', 'ghe-copilot': 'GitHub',
    cline: 'Cline', clinepass: 'Cline',
    'devin-cli': 'Devin', 'devin-desktop': 'Devin',
    'amazon-q': 'Amazon / AWS', kiro: 'Amazon / AWS',
  };
  const brandOf = (id, name) => BRAND[id] || name.replace(/ Web.*$/, '').replace(/ \(.*\)$/, '');
  function entries() {
    const out = [];
    const api = (typeof AGENT_PROVIDERS !== 'undefined' ? AGENT_PROVIDERS : []);
    for (const p of api) {
      if (p.oauth || p.web) continue;
      const method = p.id === 'auto' ? 'Free' : p.id === 'custom' ? 'Custom' : p.local ? 'On device' : 'API key';
      out.push({ id: p.id, name: p.label, method, brand: brandOf(p.id, p.label), kind: 'api', picker: true });
    }
    // DeepSeek has no built-in API-key slot; its API key goes through Custom.
    out.push({ id: 'custom', name: 'DeepSeek API key (via Custom provider)', method: 'API key / Custom', brand: 'DeepSeek', kind: 'api', picker: true, alias: true });
    for (const p of (window.__oauthProviders?.LIST || []))
      out.push({ id: p.id, name: p.name, method: 'OAuth', brand: brandOf(p.id, p.name), kind: 'oauth', ref: p, note: p.note, picker: true });
    for (const p of (window.__webCookieProviders?.LIST || []))
      out.push({ id: p.id, name: p.name, method: 'Web Cookie', brand: brandOf(p.id, p.name), kind: 'cookie', ref: p, note: p.note, picker: true });
    return out;
  }
  function connect(e) {
    if (e.kind === 'oauth') window.__oauthProviders.connect(e.ref);
    else if (e.kind === 'cookie') window.__webCookieProviders.connect(e.ref);
    else if (appRef?.openSettings) appRef.openSettings('providers', e.id);
  }
  function accounts(e) {
    const add = () => {
      if (e.kind === 'oauth') {
        const label = prompt('Label for the new account (optional)', '') || '';
        window.__oauthProviders.connect(e.ref, { add: true, label });
      } else connect(e);
    };
    MultiAccounts.open(e.id, e.name, add);
  }
  function open() {
    const all = entries();
    let filter = 'All', query = '';
    const connected = new Set();
    const listEl = h('div', { class: 'provider-panel-list' });
    const countEl = h('p', { class: 'field-hint', role: 'status' });
    const chips = ['All', 'API key', 'OAuth', 'Web Cookie', 'Connected'].map((f) =>
      h('button', { type: 'button', class: 'btn btn-default btn-sm provider-filter-chip', 'data-filter': f,
        onclick: () => { filter = f; render(); } }, f));
    const search = h('input', { class: 'input', type: 'search', placeholder: 'Search providers…',
      'aria-label': 'Search providers', autocomplete: 'off',
      oninput: () => { query = search.value.trim().toLowerCase(); render(); } });
    function matches(e) {
      if (filter === 'Connected' && !connected.has(e.id)) return false;
      if (filter !== 'All' && filter !== 'Connected' && !e.method.includes(filter)) return false;
      if (query && !(e.brand + ' ' + e.name + ' ' + e.method).toLowerCase().includes(query)) return false;
      return true;
    }
    function row(e) {
      const isConn = connected.has(e.id) || e.id === 'auto' || e.id === 'webllm';
      const inUse = appRef?.settings?.get?.('provider') === e.id && !e.alias;
      return h('li', { class: 'vault-row provider-panel-row', 'data-provider-id': e.id, 'data-method': e.method },
        h('div', { class: 'vault-row-text' },
          h('p', { class: 'vault-row-name' }, e.name, ' ',
            h('span', { class: 'chip provider-method-chip' }, e.method),
            inUse ? h('span', { class: 'chip' }, 'In use') : null),
          h('p', { class: 'vault-row-sub provider-panel-status' },
            isConn ? '✓ Connected' : 'Not connected',
            e.picker ? ' · in model picker' : '')),
        h('div', { class: 'vault-row-actions' },
          e.id === 'auto' || e.id === 'webllm' ? null :
            h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: () => accounts(e) }, 'Accounts'),
          h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: () => connect(e) },
            e.kind === 'api' ? 'Open' : isConn ? 'Reconnect' : 'Connect')));
    }
    function render() {
      for (const c of chips) c.classList.toggle('is-active', c.dataset.filter === filter);
      const shown = all.filter(matches);
      const groups = new Map();
      for (const e of shown) {
        if (!groups.has(e.brand)) groups.set(e.brand, []);
        groups.get(e.brand).push(e);
      }
      const order = [...groups.keys()].sort((a, b) =>
        (a === 'Free Router' ? -1 : b === 'Free Router' ? 1 : a.localeCompare(b)));
      listEl.replaceChildren(...order.map((brand) =>
        h('div', { class: 'provider-group provider-panel-group', 'data-brand': brand },
          h('div', { class: 'provider-group-label' }, brand),
          h('ul', { class: 'vault-list' }, ...groups.get(brand).map(row)))));
      if (!shown.length) listEl.replaceChildren(h('p', { class: 'field-hint' }, 'No providers match.'));
      countEl.textContent = `${shown.length} of ${all.length} provider methods · ${connected.size} connected`;
    }
    const routingSection = window.__routing?.panelSection ? window.__routing.panelSection() : null;
    const body = h('div', { class: 'vault-screen provider-panel' },
      routingSection,
      h('p', { class: 'field-hint' }, 'Every provider in one place. Same provider, different ways to connect — API key, OAuth sign-in, or web cookie — grouped together.'),
      search,
      h('div', { class: 'provider-filter-row', role: 'group', 'aria-label': 'Filter by method' }, ...chips),
      countEl, listEl);
    render();
    openDialog({ title: 'Providers', description: 'API key, OAuth, Web Cookie, Custom and Free Router — all here.', body, size: 'lg', align: 'top' });
    // Connected status from the engine key store, painted when it arrives.
    (async () => {
      const ids = [...new Set(all.map((e) => e.id))];
      await Promise.all(ids.map(async (id) => {
        try { const s = parse(await bridge.getAuthStatus(id)); if (s.hasKey || s.has_key) connected.add(id); } catch (e) {}
      }));
      render();
    })();
  }
  function install(app) {
    appRef = app;
    for (const footer of doc.querySelectorAll('.sidebar-footer')) {
      // One panel replaces the separate OAuth / Web Cookie buttons.
      footer.querySelector('.oauth-open')?.remove();
      footer.querySelector('.web-cookie-open')?.remove();
      if (footer.querySelector('.providers-open')) continue;
      const btn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm providers-open',
        onclick: () => { app.setMobileSidebar?.(false); open(); } }, 'Providers');
      footer.appendChild(btn);
    }
  }
  const api = { install, open, entries };
  if (typeof window !== 'undefined') window.__providerPanel = api;
  return api;
})();
