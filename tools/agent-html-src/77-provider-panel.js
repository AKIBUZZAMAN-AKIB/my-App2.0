/* Settings > Providers is the single home for every provider method.
   Brand-grouped search/filter list (API key / OAuth 22 / Web Cookie 10 /
   Custom / Free Router / On device), current-selection card, routing
   groups, and a provider detail that reuses the core Settings detail
   (API key, Custom form, Free Router config, models — nothing lost)
   with Connect/Reconnect and Accounts inline on top.
   The sidebar Providers button and the model-picker footer both open
   Settings > Providers; there is no duplicate panel dialog any more. */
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
  const markOf = (id) => (typeof AGENT_PROVIDERS !== 'undefined'
    && AGENT_PROVIDERS.find((p) => p.id === id)?.mark) || '?';
  function entries() {
    const out = [];
    const api = (typeof AGENT_PROVIDERS !== 'undefined' ? AGENT_PROVIDERS : []);
    for (const p of api) {
      if (p.oauth || p.web) continue;
      const method = p.id === 'auto' ? 'Free' : p.id === 'custom' ? 'Custom' : p.local ? 'On device' : 'API key';
      out.push({ id: p.id, name: p.label, method, brand: brandOf(p.id, p.label),
        kind: p.id === 'auto' ? 'free' : p.local ? 'local' : 'api', picker: true });
    }
    // DeepSeek has no built-in API-key slot; its API key goes through Custom.
    out.push({ id: 'custom', name: 'DeepSeek API key (via Custom provider)', method: 'API key / Custom',
      brand: 'DeepSeek', kind: 'api', picker: true, alias: true });
    for (const p of (window.__oauthProviders?.LIST || []))
      out.push({ id: p.id, name: p.name, method: 'OAuth', brand: brandOf(p.id, p.name),
        kind: 'oauth', ref: p, note: p.note, unsupported: p.unsupported || null,
        picker: !p.unsupported });
    for (const p of (window.__webCookieProviders?.LIST || []))
      out.push({ id: p.id, name: p.name, method: 'Web Cookie', brand: brandOf(p.id, p.name),
        kind: 'cookie', ref: p, note: p.note, picker: true });
    return out;
  }
  const FILTERS = ['All', 'Connected', 'API key', 'OAuth', 'Web Cookie', 'Custom', 'Free'];
  /** Pure list logic (unit-tested): filter + search + brand grouping. */
  function groupEntries(all, filter, query, connectedIds) {
    const q = String(query || '').trim().toLowerCase();
    const connected = connectedIds instanceof Set ? connectedIds : new Set(connectedIds || []);
    const shown = all.filter((e) => {
      if (filter === 'Connected' && !connected.has(e.id)) return false;
      if (filter && filter !== 'All' && filter !== 'Connected' && !e.method.includes(filter)) return false;
      if (q && !(e.brand + ' ' + e.name + ' ' + e.method + ' ' + e.id).toLowerCase().includes(q)) return false;
      return true;
    });
    const groups = new Map();
    for (const e of shown) {
      if (!groups.has(e.brand)) groups.set(e.brand, []);
      groups.get(e.brand).push(e);
    }
    const order = [...groups.keys()].sort((a, b) =>
      (a === 'Free Router' ? -1 : b === 'Free Router' ? 1 : a.localeCompare(b)));
    return { shown, groups: order.map((brand) => ({ brand, entries: groups.get(brand) })) };
  }
  function selectionKind(raw) {
    const s = String(raw || 'auto');
    return s === 'auto' ? 'Auto · Free Router'
      : s.startsWith('group:') ? 'Routing group'
      : s.startsWith('pin:') ? 'Pinned account + model' : 'Provider + model';
  }
  function open() {
    // No duplicate panel: the sidebar button lands in Settings.
    if (appRef?.openSettings) appRef.openSettings('providers');
  }
  function openProvider(id) {
    if (appRef?.openSettings) appRef.openSettings('providers', id);
  }
  function connectEntry(e, opts) {
    if (e.kind === 'oauth') window.__oauthProviders.connect(e.ref, opts);
    else if (e.kind === 'cookie') window.__webCookieProviders.connect(e.ref, opts);
    else openProvider(e.id);
  }

  /* ---------- Settings > Providers home ---------- */
  function homeSection(ctx) {
    const settings = ctx.settings;
    const all = entries();
    let filter = 'All';
    let query = '';
    let checking = true;
    let checkError = '';
    const connected = new Set(['auto', 'webllm']);
    const syncConnected = () => {
      for (const e of all)
        if (settings.status(e.id) === 'connected') connected.add(e.id);
        else if (e.id !== 'auto' && e.id !== 'webllm') connected.delete(e.id);
    };
    syncConnected();
    const wrap = h('div', { class: 'settings-section provider-home' });
    const currentCard = h('section', { class: 'provider-current-card', 'aria-label': 'Current selection' });
    const search = h('input', { class: 'input provider-search', type: 'search',
      placeholder: 'Search providers, brands or methods…',
      'aria-label': 'Search providers', autocomplete: 'off', spellcheck: false,
      oninput: () => { query = search.value; renderList(); } });
    const chipsEl = h('div', { class: 'provider-filter-row routing-chip-row routing-chip-scroll',
      role: 'group', 'aria-label': 'Filter providers by method' });
    const countEl = h('p', { class: 'field-hint provider-count', role: 'status' });
    const listEl = h('div', { class: 'provider-panel-list' });
    const routingSection = window.__routing?.panelSection
      ? window.__routing.panelSection() : null;

    function paintCurrent() {
      const raw = String(settings.get('provider') || 'auto');
      const label = settings.modelLabel ? settings.modelLabel() : raw;
      currentCard.replaceChildren(
        h('div', { class: 'provider-current-text' },
          h('p', { class: 'provider-current-label' }, 'Current selection · next message'),
          h('p', { class: 'provider-current-value', title: settings.selectionTitle?.() || label }, label),
          h('p', { class: 'field-hint' }, selectionKind(raw)
            + ' — change it any time from the model picker in chat.')),
        h('div', { class: 'provider-current-actions' },
          routingSection ? h('button', { type: 'button', class: 'btn btn-outline btn-sm',
            onclick: () => routingSection.scrollIntoView({ block: 'start', behavior: 'smooth' }) },
            'Routing groups') : null,
          raw === 'auto' ? null : h('button', { type: 'button', class: 'btn btn-ghost btn-sm',
            onclick: () => {
              settings.set({ provider: 'auto', model: '' });
              toast('Selection cleared. Free Router will be used.', { type: 'success' });
              paintCurrent(); renderList();
            } }, 'Clear')));
    }
    function paintChips() {
      chipsEl.replaceChildren(...FILTERS.map((f) =>
        h('button', { type: 'button',
          class: 'btn btn-default btn-sm choice-chip provider-filter-chip' + (filter === f ? ' is-active' : ''),
          'data-filter': f, 'aria-pressed': String(filter === f),
          onclick: () => { filter = f; renderList(); } }, f)));
    }
    function row(e, sortable) {
      const isConn = connected.has(e.id);
      const raw = String(settings.get('provider') || 'auto');
      const inUse = !e.alias && (raw === e.id
        || (raw.startsWith('pin:') && raw.slice(4).split(/[@/]/)[0] === e.id));
      const model = raw === e.id && e.id !== 'auto' ? settings.get('model') : '';
      const statusText = e.unsupported || (e.alias
        ? (isConn ? 'Custom provider saved' : 'Opens the Custom provider form')
        : settings.statusLabel(e.id));
      return h('li', { class: 'provider-row provider-panel-row', 'data-id': e.id,
        'data-provider-id': e.id, 'data-method': e.method, 'data-brand': e.brand },
        sortable
          ? h('button', { type: 'button', class: 'drag-handle',
              'aria-label': 'Move ' + e.name + '. Use the up and down arrow keys.',
              'data-tooltip': 'Drag to reorder' }, icon('grip-vertical'))
          : h('span', { class: 'drag-handle is-placeholder', 'aria-hidden': 'true' }),
        h('button', { type: 'button', class: 'provider-row-main',
          'aria-label': e.name + ', ' + e.method + ', ' + statusText + (inUse ? ', in use' : ''),
          onclick: () => ctx.openDetail(e.id) },
          h('span', { class: 'provider-mark', 'aria-hidden': 'true' }, markOf(e.id)),
          h('span', { class: 'provider-text' },
            h('span', { class: 'provider-name' },
              h('span', { class: 'truncate' }, e.name),
              h('span', { class: 'chip chip-muted provider-method-chip' }, e.method),
              inUse ? h('span', { class: 'chip' }, 'In use') : null),
            h('span', { class: 'provider-sub truncate provider-panel-status' },
              h('span', { class: 'status-dot', 'data-status': isConn ? 'connected' : 'off' },
                e.unsupported ? 'Unsupported' : isConn ? 'Connected' : 'Not connected'),
              ' · ' + statusText + (model ? ' · ' + model : '')
              + (e.unsupported ? '' : ' · in model picker'))),
          icon('chevron-right', 'chevron-end')));
    }
    function renderList() {
      paintChips();
      syncConnected();
      const { shown, groups } = groupEntries(all, filter, query, connected);
      countEl.textContent = checking
        ? 'Checking connections…'
        : shown.length + ' of ' + all.length + ' provider methods · '
          + [...connected].filter((id) => id !== 'auto' && id !== 'webllm').length + ' connected'
          + (checkError ? ' · ' + checkError : '');
      if (!shown.length) {
        listEl.replaceChildren(h('div', { class: 'routing-empty provider-empty' },
          h('p', { class: 'routing-empty-title' }, 'No providers match'),
          h('p', { class: 'field-hint' },
            filter === 'Connected'
              ? 'Nothing is connected yet under this search. Connect a provider first.'
              : 'Try another search or filter.'),
          h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: () => {
            query = ''; search.value = ''; filter = 'All'; renderList();
          } }, 'Clear search and filters')));
        return;
      }
      if (filter === 'API key' && !query.trim()) {
        // Drag-reorder lives here: one sortable list in picker order.
        const ids = () => settings.orderedProviders()
          .filter((p) => p.needsKey && !p.oauth && !p.web && p.id !== 'custom')
          .map((p) => p.id);
        const byId = new Map(all.filter((e) => e.method === 'API key').map((e) => [e.id, e]));
        const ul = h('ul', { class: 'provider-list', role: 'list',
          'aria-label': 'API key providers in model picker order' });
        const paintRows = () => ul.replaceChildren(
          ...ids().map((id) => byId.get(id)).filter(Boolean).map((e) => row(e, true)));
        paintRows();
        if (typeof makeSortable === 'function') {
          makeSortable(ul, {
            item: '.provider-row', handle: '.drag-handle',
            onReorder: (from, to, opts) => {
              const before = ids();
              settings.set({ providerOrder: moveItem(before, from, to) });
              paintRows();
              toast('Model picker order saved.', { type: 'success' });
              if (opts?.keyboard)
                ul.querySelector('[data-id="' + before[from] + '"] .drag-handle')?.focus();
            },
          });
        }
        listEl.replaceChildren(
          h('p', { class: 'field-hint' },
            'Drag the handle (or focus it and use ↑ ↓) to change the order the model picker shows API-key providers in.'),
          h('div', { class: 'provider-group provider-panel-group', 'data-brand': 'API key' },
            h('div', { class: 'provider-group-label' }, 'With your API key'), ul));
        return;
      }
      listEl.replaceChildren(...groups.map(({ brand, entries: rows }) =>
        h('div', { class: 'provider-group provider-panel-group', 'data-brand': brand },
          h('div', { class: 'provider-group-label' }, brand),
          h('ul', { class: 'provider-list', role: 'list' }, ...rows.map((e) => row(e, false))))));
    }
    if (ctx.chat && !ctx.chat.ready)
      wrap.append(h('p', { class: 'settings-note', 'data-type': 'info' },
        ctx.chat.native?.message || 'Providers need the app engine. Open this in the app to connect.'));
    wrap.append(
      currentCard,
      h('p', { class: 'field-hint' },
        'Every provider in one place. Same provider, different ways to connect — API key, '
        + 'OAuth sign-in, or web cookie — grouped by brand. Tap a provider for Connect, accounts and models.'),
      h('div', { class: 'provider-search-wrap' }, icon('search'), search),
      chipsEl, countEl,
      routingSection,
      h('div', { class: 'provider-list-head' },
        h('span', { class: 'provider-group-label' }, 'Providers'),
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm',
          onclick: () => { filter = 'API key'; query = ''; search.value = ''; renderList();
            listEl.scrollIntoView({ block: 'start' }); } }, 'Reorder API providers')),
      listEl);
    paintCurrent();
    renderList();
    // Fresh connected status from the engine, then repaint in place.
    (async () => {
      try {
        await settings.refreshFromNative();
        checkError = '';
      } catch (e) {
        checkError = 'status check failed';
      }
      checking = false;
      if (wrap.isConnected) { paintCurrent(); renderList(); }
    })();
    const onChanged = () => {
      if (!wrap.isConnected) { doc.removeEventListener('providers-changed', onChanged); return; }
      paintCurrent(); renderList();
    };
    doc.addEventListener('providers-changed', onChanged);
    return wrap;
  }

  /* ---------- provider detail: core form + Connect/Accounts inline ---------- */
  function detailSection(ctx) {
    const id = ctx.detail;
    const settings = ctx.settings;
    const el = ctx.providerDetail(id);
    if (ctx.chat && !ctx.chat.ready) return el;
    const entry = entries().find((e) => e.id === id && !e.alias);
    if (!entry || id === 'webllm') return el;
    const section = el.querySelector('.settings-section') || el;
    const head = section.querySelector('.provider-detail-head');
    const insertAfterHead = (node) => {
      if (head && head.nextSibling) section.insertBefore(node, head.nextSibling);
      else if (head) section.append(node);
      else section.prepend(node);
    };
    // The core hint used to send OAuth/Web users to a separate panel.
    for (const p of section.querySelectorAll('.field-hint')) {
      if (/from the Providers panel/.test(p.textContent))
        p.textContent = 'Connect below, manage accounts inline, then load models or type a model ID.';
    }
    if (id === 'auto') {
      const groups = window.__routing?.panelSection
        ? window.__routing.panelSection() : null;
      if (groups) section.append(h('div', { class: 'divider' }), groups);
      return el;
    }
    const connectBox = h('section', { class: 'provider-connect-box', 'aria-label': 'Connect' });
    let accountsEl = null;
    const refreshAccounts = () => { accountsEl?.refresh && accountsEl.refresh(); };
    const onAddAccount = (label) => {
      if (entry.kind === 'oauth') {
        window.__oauthProviders.connect(entry.ref, { add: true, label });
      } else if (entry.kind === 'cookie') {
        const form = connectBox.querySelector('.provider-connect-form');
        form?.setAddLabel && form.setAddLabel(label);
        form?.focusName && form.focusName();
        toast('Name is set. Open the site, paste the new credential, then Save as new account.',
          { type: 'success' });
      } else {
        const nameIn = connectBox.querySelector('.provider-account-name');
        if (nameIn && label) nameIn.value = label;
        const keyIn = section.querySelector('input[type="password"]');
        keyIn?.focus();
        keyIn?.scrollIntoView({ block: 'center' });
        toast('Paste the new API key, then tap “Save key as new account”.', { type: 'success' });
      }
    };
    accountsEl = (typeof MultiAccounts !== 'undefined')
      ? MultiAccounts.render(id, onAddAccount) : null;

    if (entry.unsupported) {
      connectBox.append(h('p', { class: 'field-hint', role: 'status' }, entry.unsupported),
        h('p', { class: 'field-hint' },
          'It is not offered for chat or routing on this phone.'));
      insertAfterHead(connectBox);
      return el;
    }
    if (entry.kind === 'oauth') {
      const isConn = () => settings.status(id) === 'connected';
      const nameIn = h('input', { class: 'input provider-account-name', type: 'text',
        value: '', maxlength: '80', autocomplete: 'off', 'aria-label': 'New account name',
        placeholder: 'Account name for a new sign-in' });
      let touched = false;
      nameIn.addEventListener('input', () => { touched = true; });
      const syncName = async () => {
        try {
          const out = await MultiAccounts.cmd('list', id);
          const count = (out.accounts || []).length;
          if (!touched && nameIn.isConnected) nameIn.value = MultiAccounts.nextLabel(count);
        } catch (e) {}
      };
      const statusEl = h('p', { class: 'field-hint', role: 'status' });
      const paintStatus = () => {
        statusEl.textContent = isConn()
          ? 'Connected. Reconnect replaces the active account’s sign-in; Add account keeps every account and rotates.'
          : 'Not connected yet. Name the account, then Connect — the browser sign-in opens next.';
        connectBtn.textContent = isConn() ? 'Reconnect' : 'Connect';
        addBtn.hidden = !isConn();
      };
      const connectBtn = h('button', { type: 'button', class: 'btn btn-default btn-sm',
        onclick: () => {
          // First connect uses the typed name; reconnect keeps the
          // existing account name (empty label = engine keeps it).
          window.__oauthProviders.connect(entry.ref,
            isConn() ? {} : { label: nameIn.value.trim() });
        } }, 'Connect');
      const addBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm',
        onclick: () => window.__oauthProviders.connect(entry.ref,
          { add: true, label: nameIn.value.trim() }) }, '+ Add account');
      appendKids(connectBox,
        h('div', { class: 'field-label-row' },
          h('p', { class: 'field-label' }, 'Connect'),
          h('span', { class: 'chip chip-muted provider-method-chip' }, 'OAuth')),
        window.__oauthProviders?.isAntigravity?.(entry.ref)
          ? h('p', { class: 'settings-note oauth-antigravity-note', 'data-type': 'info' },
              window.__oauthProviders.ANTIGRAVITY_NOTE)
          : null,
        entry.note ? h('p', { class: 'field-hint' }, entry.note) : null,
        h('label', { class: 'field-label' }, 'Account name', nameIn),
        h('p', { class: 'field-hint' },
          'Name for the next new account — set it before the browser opens; the saved account uses exactly this name. Reconnect keeps the current account name (rename under Accounts).'),
        statusEl,
        h('div', { class: 'row-actions provider-connect-actions' }, addBtn, connectBtn));
      paintStatus();
      syncName();
      const onChanged = (e) => {
        if (!connectBox.isConnected) { doc.removeEventListener('providers-changed', onChanged); return; }
        if (e.detail?.provider && e.detail.provider !== id) return;
        // A finished sign-in consumed the typed name; prefill the next one.
        if (e.detail?.action === 'connect') touched = false;
        paintStatus(); syncName(); refreshAccounts();
      };
      doc.addEventListener('providers-changed', onChanged);
    } else if (entry.kind === 'cookie') {
      const form = window.__webCookieProviders.renderForm(entry.ref, {
        onSaved: refreshAccounts,
      });
      appendKids(connectBox,
        h('div', { class: 'field-label-row' },
          h('p', { class: 'field-label' }, 'Connect'),
          h('span', { class: 'chip chip-muted provider-method-chip' }, 'Web Cookie')),
        form);
    } else {
      // API key / Custom: core key form stays; add named multi-account save.
      const nameIn = h('input', { class: 'input provider-account-name', type: 'text',
        value: '', maxlength: '80', autocomplete: 'off', 'aria-label': 'New account name',
        placeholder: 'Account name for a new key' });
      let touched = false;
      nameIn.addEventListener('input', () => { touched = true; });
      const errEl = h('p', { class: 'field-hint', role: 'alert' });
      const saveNew = h('button', { type: 'button', class: 'btn btn-outline btn-sm',
        onclick: async () => {
          const keyIn = section.querySelector('input[type="password"]');
          const key = keyIn?.value.trim() || '';
          const label = nameIn.value.trim();
          if (!label) { errEl.textContent = 'Name the new account first.'; nameIn.focus(); return; }
          if (!key) {
            errEl.textContent = 'Paste the new API key in the API key field first.';
            keyIn?.focus();
            return;
          }
          saveNew.disabled = true;
          try {
            await MultiAccounts.cmd('add', id, { authType: 'api_key', key, label });
            if (keyIn) keyIn.value = '';
            errEl.textContent = '';
            toast(entry.name + ' account “' + label + '” added.', { type: 'success' });
            touched = false;
            syncName();
            refreshAccounts();
          } catch (e) {
            errEl.textContent = redactSecrets(e?.message || String(e), 200);
          } finally { saveNew.disabled = false; }
        } }, 'Save key as new account');
      const syncName = async () => {
        try {
          const out = await MultiAccounts.cmd('list', id);
          if (!touched && nameIn.isConnected)
            nameIn.value = MultiAccounts.nextLabel((out.accounts || []).length);
        } catch (e) {}
      };
      connectBox.append(
        h('div', { class: 'field-label-row' },
          h('p', { class: 'field-label' }, 'More accounts'),
          h('span', { class: 'chip chip-muted provider-method-chip' }, entry.method)),
        h('p', { class: 'field-hint' },
          'The form below saves the main key. To keep several keys for this provider, '
          + 'name the account here, paste its key below, then save it as a new account. '
          + 'Accounts rotate automatically.'),
        h('label', { class: 'field-label' }, 'Account name', nameIn),
        errEl,
        h('div', { class: 'row-actions provider-connect-actions' }, saveNew));
      syncName();
    }
    insertAfterHead(connectBox);
    if (accountsEl) {
      // Accounts inline, right under Connect and above Models.
      connectBox.after(accountsEl);
      const onChanged = (e) => {
        if (!accountsEl.isConnected) { doc.removeEventListener('providers-changed', onChanged); return; }
        if (e.detail?.provider && e.detail.provider !== id) return;
        refreshAccounts();
      };
      doc.addEventListener('providers-changed', onChanged);
    }
    return el;
  }
  function settingsSection(ctx) {
    appRef = ctx.app || appRef;
    return ctx.detail ? detailSection(ctx) : homeSection(ctx);
  }
  function install(app) {
    appRef = app;
    for (const footer of doc.querySelectorAll('.sidebar-footer')) {
      // One home replaces the separate OAuth / Web Cookie buttons.
      footer.querySelector('.oauth-open')?.remove();
      footer.querySelector('.web-cookie-open')?.remove();
      if (footer.querySelector('.providers-open')) continue;
      const btn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm providers-open',
        onclick: () => { app.setMobileSidebar?.(false); open(); } }, 'Providers');
      footer.appendChild(btn);
    }
  }
  const api = { install, open, openProvider, entries, groupEntries, selectionKind,
    settingsSection, FILTERS };
  if (typeof window !== 'undefined') window.__providerPanel = api;
  return api;
})();
