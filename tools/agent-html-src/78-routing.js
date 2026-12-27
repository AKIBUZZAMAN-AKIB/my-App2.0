/* Auto-routing UI: routing groups (cheapest / strongest / coding /
   long-context / fastest + custom), dynamic model catalog with honest
   price/capability labels, route preview, and pinning one account+model.
   Everything goes through the engine bridge channel, exactly like account
   actions:
     bridge.exchangeOAuthCode('https://routing.local/action',
       JSON.stringify({ __routing_action: { action, ... } }), 'application/json')
   Selecting a group/pin stores provider `group:<id>` / `pin:...` in
   settings; the engine resolves it per request inside the session.
   Unknown price/capability stays labelled unknown — never guessed. */
const Routing = (() => {
  let appRef = null;
  const parse = (r) => { try { return typeof r === 'string' ? JSON.parse(r) : (r || {}); } catch (e) { return {}; } };
  const ALGORITHMS = [
    ['cheapest', 'Cheapest', 'Lowest known price first; unknown price never counts as free'],
    ['fastest', 'Fastest', 'Lowest observed latency first; unmeasured routes are not assumed fast'],
    ['round-robin', 'Round-robin', 'Rotate through candidates turn by turn'],
    ['least-used', 'Least used', 'Fewest past attempts first'],
    ['fill-first', 'Fill first', 'Stick to the first working candidate (priority order)'],
    ['priority', 'Priority', 'Member priority order, then catalog facts'],
  ];
  const algoLabel = (a) => (ALGORITHMS.find(([id]) => id === a) || [a, a])[1];
  const algoHint = (a) => (ALGORITHMS.find(([id]) => id === a) || ['', '', ''])[2];
  // Chat-routable provider ids the engine accepts as group members
  // (provider_catalog::provider_ids), including every OAuth provider.
  const ROUTABLE = ['anthropic', 'openai', 'gemini', 'openrouter', 'ovhcloud', 'aihorde', 'llm7',
    'opencode_zen', 'kilo', 'pollinations', 'custom', 'webllm', 'deepseek-web', 'claude-web',
    'kimi-web', 'huggingchat', 'perplexity-web', 'venice-web', 'notion-web', 'gemini-web',
    'blackbox-web', 't3-web', 'gemini-cli', 'antigravity', 'agy', 'amazon-q', 'kiro',
    'claude-code', 'cline', 'clinepass', 'codebuddy-cn', 'codex', 'cursor',
    'devin-desktop', 'github-copilot', 'ghe-copilot', 'grok-build', 'kimi-coding',
    'muse-code', 'openference', 'xai-oauth', 'zed-hosted'];
  // Devin CLI (local binary) and Qoder (desktop WASM signing) are
  // unsupported on mobile and are never routing candidates.
  const OAUTH_LABELS = { 'gemini-cli': 'Gemini CLI', antigravity: 'Antigravity', agy: 'Antigravity CLI',
    'amazon-q': 'Amazon Q', kiro: 'Kiro AI', 'claude-code': 'Claude Code', cline: 'Cline',
    clinepass: 'ClinePass', 'codebuddy-cn': 'CodeBuddy CN', codex: 'OpenAI Codex', cursor: 'Cursor',
    'devin-cli': 'Devin CLI', 'devin-desktop': 'Devin Desktop', 'github-copilot': 'GitHub Copilot',
    'ghe-copilot': 'GitHub Enterprise Copilot', 'grok-build': 'Grok Build', 'kimi-coding': 'Kimi Code',
    'muse-code': 'Muse Code', openference: 'Openference', qoder: 'Qoder', 'xai-oauth': 'xAI (Grok)',
    'zed-hosted': 'Zed Hosted Models' };
  const WEB_IDS = new Set(['deepseek-web', 'claude-web', 'kimi-web', 'huggingchat',
    'perplexity-web', 'venice-web', 'notion-web', 'gemini-web', 'blackbox-web', 't3-web']);
  const WEB_LABELS = { 'deepseek-web': 'DeepSeek Web', 'claude-web': 'Claude Web', 'kimi-web': 'Kimi Web',
    huggingchat: 'HuggingChat', 'perplexity-web': 'Perplexity Web', 'venice-web': 'Venice Web',
    'notion-web': 'Notion AI Web', 'gemini-web': 'Gemini Web', 'blackbox-web': 'Blackbox Web', 't3-web': 't3.chat' };
  const providerLabel = (id) => WEB_LABELS[id] || OAUTH_LABELS[id]
    || (typeof AGENT_PROVIDERS !== 'undefined' && AGENT_PROVIDERS.find((p) => p.id === id)
      ? (typeof agentProvider === 'function' ? agentProvider(id).label : id) : id);

  /* ---------- pure helpers (unit-tested) ---------- */
  const slugify = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 64) || 'group';
  const fmtCtx = (n) => !n ? null : n >= 1e6 ? (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M ctx'
    : Math.round(n / 1000) + 'k ctx';
  const fmtPrice = (n) => n === 0 ? '$0' : n < 0.01 ? '$' + n.toFixed(4) : n < 1 ? '$' + n.toFixed(3) : '$' + n.toFixed(2);
  const includedLabel = (src) => src === 'local'
    ? 'Local · no per-token price'
    : 'Included in plan · no per-token price';
  const includedSource = (m, provider) => {
    const src = m.priceSource || null;
    if (src === 'subscription' || src === 'web_cookie' || src === 'local') return src;
    if (provider === 'webllm') return 'local';
    if (provider && WEB_IDS.has(provider)) return 'web_cookie';
    if (provider && OAUTH_LABELS[provider]) return 'subscription';
    return null;
  };
  /** Price text with provenance; unknown only when truly unknown. */
  function priceLabel(m, provider) {
    m = m || {};
    const src = m.priceSource || null;
    const hasIn = typeof m.inputPricePerMillionUsd === 'number';
    const hasOut = typeof m.outputPricePerMillionUsd === 'number';
    if (hasIn && hasOut) {
      if (m.inputPricePerMillionUsd === 0 && m.outputPricePerMillionUsd === 0)
        return 'Free · $0 · price: ' + (src || 'server');
      return fmtPrice(m.inputPricePerMillionUsd) + ' in / ' + fmtPrice(m.outputPricePerMillionUsd)
        + ' out per 1M · price: ' + (src || 'server');
    }
    if (m.isFree === true) return 'Free · $0 · price: ' + (src || 'catalog');
    const included = includedSource(m, provider);
    if (included) return includedLabel(included);
    if (hasIn || hasOut) return 'Partial price · price: ' + (src || 'unknown');
    return 'Price unknown';
  }
  /** Wire-format family: anthropic / openai / gemini / web / on-device. */
  function formatOf(provider, m) {
    if (WEB_IDS.has(provider)) return 'web';
    const p = (m && m.protocol) || '';
    if (p.startsWith('anthropic')) return 'anthropic';
    if (p.startsWith('gemini')) return 'gemini';
    if (p.startsWith('webllm')) return 'on-device';
    if (p.startsWith('openai')) return 'openai';
    if (provider === 'anthropic') return 'anthropic';
    if (provider === 'gemini') return 'gemini';
    if (provider === 'webllm') return 'on-device';
    return 'openai';
  }
  /** Capability chips; tri-state: true shows, false shows "no X", absent = unreported. */
  function capChips(provider, m) {
    const chips = [];
    const cap = (v, yes, no) => { if (v === true) chips.push(yes); else if (v === false) chips.push(no); };
    cap(m.toolCalling, 'tools', 'no tools');
    cap(m.vision, 'vision', 'no vision');
    cap(m.reasoning, 'reasoning', 'no reasoning');
    const ctx = fmtCtx(m.contextLength);
    chips.push(ctx || 'ctx unknown');
    chips.push(formatOf(provider, m));
    if (m.metadataSource && m.metadataSource !== 'server') chips.push('list: ' + m.metadataSource);
    return chips;
  }
  function modelMatches(provider, m, f) {
    if (f.tools && m.toolCalling !== true) return false;
    if (f.vision && m.vision !== true) return false;
    if (f.reasoning && m.reasoning !== true) return false;
    if (f.minContext && !(m.contextLength >= f.minContext)) return false;
    if (f.format && formatOf(provider, m) !== f.format) return false;
    if (f.provider && provider !== f.provider) return false;
    if (f.query) {
      const q = f.query.toLowerCase();
      const hay = (provider + ' ' + providerLabel(provider) + ' ' + m.id + ' ' + (m.name || '')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }
  const reqSummary = (r) => {
    const parts = [];
    if (r && r.tools) parts.push('tools');
    if (r && r.vision) parts.push('vision');
    if (r && r.reasoning) parts.push('reasoning');
    if (r && r.minContextTokens) parts.push('≥' + fmtCtx(r.minContextTokens).replace(' ctx', ''));
    return parts.length ? 'needs ' + parts.join(' · ') : 'no requirements';
  };
  const membersSummary = (g) => (!g.members || !g.members.length)
    ? 'all connected pool' : g.members.length + ' member' + (g.members.length === 1 ? '' : 's');
  const groupSummary = (g) => algoLabel(g.algorithm) + ' · ' + reqSummary(g.requirements) + ' · ' + membersSummary(g);
  /** Why a candidate sits where it does, from observed facts only. */
  function candidateWhy(c, algorithm) {
    const bits = [];
    bits.push(priceLabel(c, c.provider));
    if (typeof c.avgLatencyMs === 'number') bits.push('avg ' + (c.avgLatencyMs >= 10000
      ? (c.avgLatencyMs / 1000).toFixed(1) + 's' : Math.round(c.avgLatencyMs) + 'ms'));
    else bits.push('latency unmeasured');
    if (typeof c.successRate === 'number' && c.attempts)
      bits.push(Math.round(c.successRate * 100) + '% ok of ' + c.attempts);
    else bits.push('no history yet');
    if (c.coolingDown) bits.push('cooling down' + (c.cooldownUntil
      ? ' until ' + new Date(c.cooldownUntil * 1000).toLocaleTimeString() : ''));
    if (algorithm === 'cheapest' && !(typeof c.inputPricePerMillionUsd === 'number')
        && !includedSource(c, c.provider))
      bits.push('unknown price sorts after known prices');
    return bits.join(' · ');
  }
  const pinString = (provider, accountId, model) =>
    'pin:' + provider + (accountId ? '@' + accountId : '') + '/' + model;
  function parseProviderString(raw) {
    const s = String(raw || '');
    if (s.startsWith('group:')) return { kind: 'group', id: s.slice(6) };
    if (s.startsWith('pin:')) {
      const rest = s.slice(4); const slash = rest.indexOf('/');
      if (slash < 0) return { kind: 'pin', provider: rest, accountId: null, model: '' };
      const head = rest.slice(0, slash); const at = head.indexOf('@');
      return { kind: 'pin', provider: at < 0 ? head : head.slice(0, at),
        accountId: at < 0 ? null : head.slice(at + 1), model: rest.slice(slash + 1) };
    }
    return { kind: 'provider', id: s };
  }

  /* ---------- engine channel ---------- */
  async function cmd(action, extra) {
    if (typeof bridge === 'undefined' || !bridge.available) throw new Error('Routing needs the app engine.');
    const out = parse(await bridge.exchangeOAuthCode('https://routing.local/action',
      JSON.stringify({ __routing_action: { action, ...(extra || {}) } }), 'application/json'));
    if (out && (out.success === false || out.error))
      throw new Error(out.error || out.message || 'Routing action failed.');
    return out;
  }
  let groupsCache = null;      // { groups, algorithms }
  let modelsCache = null;      // providers: [{provider, accounts, models, catalogError}]
  async function loadGroups(force) {
    if (groupsCache && !force) return groupsCache;
    const out = await cmd('list-groups');
    groupsCache = { groups: out.groups || [], algorithms: out.algorithms || ALGORITHMS.map(([id]) => id) };
    if (typeof window !== 'undefined')
      window.__routingGroupNames = Object.fromEntries(groupsCache.groups.map((g) => [g.id, g.name]));
    return groupsCache;
  }
  async function loadModels(force) {
    if (modelsCache && !force) return modelsCache;
    const out = await cmd('list-models', { forceRefresh: !!force });
    modelsCache = out.providers || [];
    // Account labels for the composer selection label (pin:provider@account/model).
    if (typeof window !== 'undefined') {
      const labels = {};
      for (const entry of modelsCache)
        for (const a of entry.accounts || [])
          if (a && a.id && a.label) labels[entry.provider + '@' + a.id] = a.label;
      window.__routingAccountLabels = labels;
    }
    return modelsCache;
  }
  /** Drop cached groups/catalog. Called after connect, account changes,
      key saves and group edits so the picker never paints stale data. */
  function invalidate(provider) {
    groupsCache = null;
    modelsCache = null;
    if (typeof window !== 'undefined') {
      window.__routingAccountLabels = {};
      // Group names are reloaded lazily; keep the old map until then so
      // the composer label does not flash a raw group id.
    }
    if (provider && appRef?.settings?.models) delete appRef.settings.models[provider];
  }
  /* Recent + favourite model picks, device-local only. */
  const PICKS_KEY = 'nativekit.model-picker.v1';
  function loadPicks() {
    try {
      const v = JSON.parse(localStorage.getItem(PICKS_KEY) || 'null');
      if (v && Array.isArray(v.recent) && Array.isArray(v.favourites)) return v;
    } catch (e) {}
    return { recent: [], favourites: [] };
  }
  function savePicks(picks) {
    try { localStorage.setItem(PICKS_KEY, JSON.stringify(picks)); } catch (e) {}
  }
  const pickKey = (x) => x.provider + '@' + (x.accountId || '') + '/' + x.model;
  function recordRecent(pick) {
    const picks = loadPicks();
    picks.recent = [pick, ...picks.recent.filter((x) => pickKey(x) !== pickKey(pick))].slice(0, 8);
    savePicks(picks);
    return picks;
  }
  function toggleFavourite(pick) {
    const picks = loadPicks();
    const on = picks.favourites.some((x) => pickKey(x) === pickKey(pick));
    picks.favourites = on
      ? picks.favourites.filter((x) => pickKey(x) !== pickKey(pick))
      : [pick, ...picks.favourites].slice(0, 24);
    savePicks(picks);
    return { picks, on: !on };
  }
  const isFavourite = (picks, pick) => picks.favourites.some((x) => pickKey(x) === pickKey(pick));
  /** Client-side group validation mirroring the engine's validate_group,
      plus the pool/members rule the editor UI promises. Returns an error
      string, or '' when the draft can be saved. */
  function validateGroupDraft(draft, existingIds) {
    const name = String(draft.name || '').trim();
    if (!name) return 'Give the group a name.';
    if (name.length > 128) return 'Group name must be at most 128 characters.';
    if (!/^[a-z0-9_-]{1,64}$/.test(draft.id || ''))
      return 'Group id must be 1-64 characters of a-z, 0-9, - or _.';
    if (draft.isNew && (existingIds || []).includes(draft.id))
      return 'A group with id “' + draft.id + '” already exists. Change the id.';
    if (!ALGORITHMS.some(([id]) => id === draft.algorithm))
      return 'Choose a routing algorithm.';
    const members = draft.members || [];
    if (!draft.pool && !members.length)
      return 'Add at least one member, or switch to the all-connected pool.';
    if (members.length > 64) return 'A group accepts at most 64 members.';
    for (const m of members) {
      if (!ROUTABLE.includes(m.provider))
        return 'Member provider “' + m.provider + '” is not a chat-routable provider.';
      if (m.model && m.model.length > 512) return 'A member model id is too long (max 512).';
      if (!Number.isInteger(m.priority)) return 'Member priority must be a whole number.';
    }
    const min = draft.requirements && draft.requirements.minContextTokens;
    if (min && !(min >= 1024 && min <= 10000000))
      return 'Minimum context must be between 1024 and 10000000 tokens.';
    return '';
  }
  /** A clone draft: same policy, new identity, never builtin. */
  function cloneDraft(group, existingIds) {
    const base = slugify(group.name + ' copy');
    let id = base; let n = 2;
    while ((existingIds || []).includes(id)) { id = base + '-' + n; n++; }
    return { id, name: group.name + ' copy', builtin: false,
      algorithm: group.algorithm, members: JSON.parse(JSON.stringify(group.members || [])),
      requirements: { ...(group.requirements || {}) }, enabled: group.enabled !== false };
  }
  const currentProvider = () => String(appRef?.settings?.get?.('provider') || 'auto');
  function selectProviderString(value, label) {
    appRef.settings.set({ provider: value, model: '' });
    toast(label + ' selected. It applies to your next message.',
      { type: 'success' });
  }
  const selectGroup = (g) => selectProviderString('group:' + g.id, 'Group “' + g.name + '”');
  const errToast = (e) => toast(e?.message || String(e), { type: 'error' });

  /* ---------- route preview ---------- */
  function previewBody(group) {
    const wrap = h('div', { class: 'routing-preview' });
    const paint = async (force) => {
      wrap.replaceChildren(h('p', { class: 'field-hint' }, 'Resolving candidates from connected accounts…'));
      try {
        const out = await cmd('preview-route', { groupId: group.id, toolsRequired: true, forceRefresh: !!force });
        const cands = out.candidates || []; const skipped = out.skipped || [];
        const kids = [
          h('p', { class: 'field-hint' }, algoLabel(group.algorithm) + ' — ' + algoHint(group.algorithm)
            + '. Order below is the order requests will try. Preview changes nothing.'),
        ];
        if (!cands.length)
          kids.push(h('p', { class: 'settings-note', 'data-type': 'error' },
            'No candidate can serve this group right now. Connect a provider, or loosen the requirements.'));
        kids.push(h('ol', { class: 'vault-list routing-candidates' }, ...cands.map((c, i) =>
          h('li', { class: 'vault-row routing-candidate', 'data-provider': c.provider, 'data-model': c.model },
            h('div', { class: 'vault-row-text' },
              h('p', { class: 'vault-row-name' }, '#' + (i + 1) + ' ' + providerLabel(c.provider)
                + (c.accountLabel ? ' · ' + c.accountLabel : '') + ' / ' + c.model,
                c.coolingDown ? h('span', { class: 'chip routing-chip-warn' }, 'cooling down') : null),
              h('p', { class: 'vault-row-sub' }, candidateWhy(c, group.algorithm)),
              h('p', { class: 'routing-chips' }, ...capChips(c.provider, c).map((t) =>
                h('span', { class: 'chip routing-chip' }, t)))),
            h('div', { class: 'vault-row-actions' },
              h('button', { type: 'button', class: 'btn btn-default btn-sm',
                onclick: () => selectProviderString(c.pin || pinString(c.provider, c.accountId, c.model),
                  'Pinned ' + providerLabel(c.provider) + ' / ' + c.model) }, 'Pin this'))))));
        if (skipped.length)
          kids.push(h('div', { class: 'routing-skipped' },
            h('p', { class: 'field-label' }, 'Skipped, and why'),
            h('ul', { class: 'routing-skipped-list' }, ...skipped.map((s) => h('li', null, String(s))))));
        kids.push(h('div', { class: 'row-actions' },
          h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: () => paint(true) },
            'Refresh catalogs'),
          h('button', { type: 'button', class: 'btn btn-default btn-sm',
            onclick: () => selectGroup(group) }, 'Use this group')));
        wrap.replaceChildren(...kids);
      } catch (e) {
        wrap.replaceChildren(h('p', { class: 'settings-note', 'data-type': 'error' },
          'Preview failed: ' + (e?.message || e)));
      }
    };
    paint(false);
    return wrap;
  }
  const openPreview = (group) => openDialog({
    title: 'Route preview — ' + group.name,
    description: 'Ordered candidates with the reason each sits there, plus what was skipped.',
    body: previewBody(group), size: 'lg', align: 'top',
  });

  /* ---------- custom choice sheet (no native dropdowns) ---------- */
  function choiceSheet(trigger, title, options, onPick, opts) {
    opts = opts || {};
    openPopover(trigger, (el, close) => {
      el.classList.add('choice-sheet');
      const list = h('div', { class: 'model-popover-list scroll-thin choice-sheet-list',
        role: 'listbox', 'aria-label': title });
      const search = h('input', { type: 'search', class: 'input',
        placeholder: opts.searchPlaceholder || ('Search ' + title.toLowerCase()),
        'aria-label': 'Search ' + title, autocomplete: 'off', spellcheck: false });
      const paint = () => {
        const q = search.value.trim().toLowerCase();
        const shown = options.filter((o) => !q
          || (o.label + ' ' + (o.sub || '') + ' ' + o.value).toLowerCase().includes(q));
        const kids = shown.slice(0, 120).map((o) => menuItem({
          label: o.label, sub: o.sub, checked: !!o.checked, disabled: !!o.disabled,
          role: 'option', attrs: { 'data-value': o.value },
          onSelect: () => onPick(o.value, o),
        }, close));
        if (opts.allowCustom && q && !options.some((o) => o.value.toLowerCase() === q)) {
          const typed = search.value.trim();
          const item = menuItem({ label: (opts.customLabel || 'Use') + ' “' + typed + '”',
            icon: 'plus', role: 'option', onSelect: () => onPick(typed, { value: typed, custom: true }) }, close);
          item.classList.add('is-action');
          kids.push(item);
        }
        if (!kids.length)
          kids.push(h('div', { class: 'menu-label choice-sheet-empty' },
            opts.emptyText || 'Nothing matches.'));
        if (shown.length > 120)
          kids.push(h('div', { class: 'menu-label' }, (shown.length - 120) + ' more. Keep typing.'));
        list.replaceChildren(...kids);
      };
      search.addEventListener('input', paint);
      search.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.menu-item')?.focus(); }
        else if (e.key === 'Enter') { e.preventDefault(); list.querySelector('.menu-item:not([aria-disabled="true"])')?.click(); }
      });
      paint();
      el.append(h('div', { class: 'choice-sheet-head' }, title),
        h('div', { class: 'model-popover-search' }, icon('search'), search), list);
      el.addEventListener('keydown', (e) => {
        if (e.target !== search && typeof menuKeys === 'function') menuKeys(el, e);
      });
      const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      requestAnimationFrame(() => ((coarse ? null : search)
        || list.querySelector('.menu-item[aria-selected="true"]') || list.querySelector('.menu-item'))
        ?.focus({ preventScroll: true }));
    }, { class: 'model-popover choice-sheet-pop', side: 'bottom', align: 'start', label: title });
  }
  const choiceButton = (label, sub, ariaLabel) => h('button', {
    type: 'button', class: 'input choice-button', 'aria-label': ariaLabel || label,
    'aria-haspopup': 'listbox', 'aria-expanded': 'false',
  }, h('span', { class: 'choice-button-text' },
    h('span', { class: 'truncate choice-button-label' }, label),
    sub ? h('span', { class: 'truncate choice-button-sub' }, sub) : null),
    icon('chevron-down', 'choice-button-chev'));

  /* ---------- group actions shared by panel + picker ---------- */
  async function groupAction(action, extra, onDone) {
    const out = await cmd(action, extra);
    const groups = out.groups || [];
    // Dispatch FIRST: our own providers-changed listener invalidates the
    // caches synchronously, so caching before dispatch would be wiped
    // (and the picker would lose the fresh group list + account labels).
    try { doc.dispatchEvent(new CustomEvent('providers-changed', { detail: { action } })); } catch (e) {}
    groupsCache = { groups, algorithms: out.algorithms || [] };
    if (typeof window !== 'undefined')
      window.__routingGroupNames = Object.fromEntries(groups.map((g) => [g.id, g.name]));
    onDone && onDone(groups);
    return groups;
  }
  function confirmAction(title, description, confirmLabel, fn) {
    if (typeof confirmDialog === 'function') {
      confirmDialog({ title, description, confirmLabel, destructive: true,
        onConfirm: () => Promise.resolve(fn()).catch(errToast) });
    } else {
      // No dialog primitive in this build: do nothing rather than
      // falling back to a native confirm.
      toast(title + ' unavailable in this build.', { type: 'error' });
    }
  }
  function groupMoreMenu(trigger, group, refresh) {
    const options = [
      { value: 'preview', label: 'Preview route', sub: 'Ordered candidates and why' },
      { value: 'edit', label: 'Edit / rename', sub: 'Algorithm, requirements, members' },
      { value: 'clone', label: 'Clone group', sub: 'Same policy, new name and id' },
      { value: 'toggle', label: group.enabled === false ? 'Enable group' : 'Disable group',
        sub: group.enabled === false ? 'Make it selectable again' : 'Keep it, but do not route to it' },
      group.builtin
        ? { value: 'reset', label: 'Reset to defaults', sub: 'Restore the shipped builtin policy' }
        : { value: 'delete', label: 'Delete group', sub: 'Chats using it fall back to Free Router' },
    ];
    choiceSheet(trigger, group.name, options, async (value) => {
      try {
        if (value === 'preview') openPreview(group);
        else if (value === 'edit') openEditor(group, refresh);
        else if (value === 'clone') {
          const ids = (groupsCache?.groups || []).map((g) => g.id);
          const draft = cloneDraft(group, ids);
          await groupAction('create-group', { group: draft }, refresh);
          toast('Group “' + draft.name + '” created.', { type: 'success' });
        } else if (value === 'toggle') {
          await groupAction('update-group',
            { group: { ...group, enabled: group.enabled === false } }, refresh);
          toast('Group “' + group.name + '” ' + (group.enabled === false ? 'enabled.' : 'disabled.'),
            { type: 'success' });
        } else if (value === 'reset') {
          confirmAction('Reset “' + group.name + '”?',
            'This restores the shipped defaults for this builtin group.', 'Reset group',
            async () => { await groupAction('reset-group', { id: group.id }, refresh);
              toast('Group reset.', { type: 'success' }); });
        } else if (value === 'delete') {
          confirmAction('Delete group “' + group.name + '”?',
            'The group is removed. Chats using it fall back to the Free Router.', 'Delete group',
            async () => { await groupAction('delete-group', { id: group.id }, refresh);
              toast('Group deleted.', { type: 'success' }); });
        }
      } catch (e) { errToast(e); }
    }, { searchPlaceholder: 'Search actions' });
  }

  /* ---------- group editor ---------- */
  function memberRow(member, catalog, hooks) {
    hooks = hooks || {};
    const state = { provider: member.provider || 'openrouter',
      accountId: member.accountId || '', model: member.model || '' };
    const entryOf = () => (catalog || []).find((p) => p.provider === state.provider);
    const accountLabel = () => {
      if (!state.accountId) return 'Any account';
      const a = (entryOf()?.accounts || []).find((x) => x.id === state.accountId);
      return a ? a.label + (a.enabled ? '' : ' (disabled)') : state.accountId;
    };
    const provBtn = choiceButton(providerLabel(state.provider), state.provider, 'Member provider');
    const acctBtn = choiceButton(accountLabel(), state.accountId ? 'Specific account' : 'Rotate accounts',
      'Member account');
    const modelBtn = choiceButton(state.model || 'Whole catalog',
      state.model ? 'Specific model' : 'Every model this provider lists', 'Member model');
    const prioIn = h('input', { class: 'input routing-member-priority', type: 'number', step: '1',
      value: member.priority ?? 0, 'aria-label': 'Member priority (lower wins)' });
    const syncLabels = () => {
      provBtn.querySelector('.choice-button-label').textContent = providerLabel(state.provider);
      provBtn.querySelector('.choice-button-sub').textContent = state.provider;
      acctBtn.querySelector('.choice-button-label').textContent = accountLabel();
      acctBtn.querySelector('.choice-button-sub').textContent =
        state.accountId ? 'Specific account' : 'Rotate accounts';
      modelBtn.querySelector('.choice-button-label').textContent = state.model || 'Whole catalog';
      modelBtn.querySelector('.choice-button-sub').textContent =
        state.model ? 'Specific model' : 'Every model this provider lists';
    };
    provBtn.addEventListener('click', () => choiceSheet(provBtn, 'Member provider',
      ROUTABLE.map((id) => ({ value: id, label: providerLabel(id), sub: id,
        checked: id === state.provider })),
      (value) => {
        if (value !== state.provider) { state.provider = value; state.accountId = ''; state.model = ''; }
        syncLabels(); hooks.onChange && hooks.onChange();
      }));
    acctBtn.addEventListener('click', () => {
      const accounts = entryOf()?.accounts || [];
      const options = [{ value: '', label: 'Any account (rotate)',
        sub: accounts.length ? accounts.length + ' account(s) on this provider' : 'No accounts listed yet',
        checked: !state.accountId },
        ...accounts.map((a) => ({ value: a.id,
          label: a.label + (a.enabled ? '' : ' (disabled)'),
          sub: a.enabled ? 'Pin this account' : 'Disabled — enable it in Settings to route here',
          checked: a.id === state.accountId }))];
      if (state.accountId && !accounts.some((a) => a.id === state.accountId))
        options.push({ value: state.accountId, label: state.accountId,
          sub: 'Saved account (not in the current catalog)', checked: true });
      choiceSheet(acctBtn, 'Member account', options, (value) => {
        state.accountId = value; syncLabels(); hooks.onChange && hooks.onChange();
      });
    });
    modelBtn.addEventListener('click', () => {
      const models = entryOf()?.models || [];
      const options = [{ value: '', label: 'Whole catalog',
        sub: models.length ? models.length + ' model(s) listed' : 'Catalog not loaded yet',
        checked: !state.model },
        ...models.map((m) => ({ value: m.id, label: m.id,
          sub: capChips(state.provider, m).join(' · ') + ' · ' + priceLabel(m, state.provider),
          checked: m.id === state.model }))];
      choiceSheet(modelBtn, 'Member model', options, (value) => {
        state.model = value; syncLabels(); hooks.onChange && hooks.onChange();
      }, { allowCustom: true, customLabel: 'Use model',
        emptyText: 'No catalog models. Type a model id to use it.' });
    });
    const upBtn = h('button', { type: 'button', class: 'btn btn-default btn-sm routing-member-move',
      'aria-label': 'Move member up', title: 'Move up (higher priority)',
      onclick: () => hooks.onMove && hooks.onMove(row, -1) }, '↑');
    const downBtn = h('button', { type: 'button', class: 'btn btn-default btn-sm routing-member-move',
      'aria-label': 'Move member down', title: 'Move down (lower priority)',
      onclick: () => hooks.onMove && hooks.onMove(row, 1) }, '↓');
    const row = h('div', { class: 'routing-member' },
      h('div', { class: 'routing-member-head' },
        h('span', { class: 'routing-member-title' }, 'Member'),
        h('span', { class: 'routing-member-tools' }, upBtn, downBtn,
          h('button', { type: 'button', class: 'btn btn-ghost btn-sm',
            onclick: () => { row.remove(); hooks.onChange && hooks.onChange(); } }, 'Remove'))),
      h('label', { class: 'field-label' }, 'Provider', provBtn),
      h('label', { class: 'field-label' }, 'Account', acctBtn),
      h('label', { class: 'field-label' }, 'Model', modelBtn),
      h('label', { class: 'routing-prio' }, 'Priority (lower wins)', prioIn));
    row.read = () => {
      const m = { provider: state.provider, priority: Number(prioIn.value) };
      if (state.accountId) m.accountId = state.accountId;
      if (state.model) m.model = state.model;
      return m;
    };
    row.setPriority = (v) => { prioIn.value = v; };
    row.priorityValue = () => Number(prioIn.value) || 0;
    return row;
  }

  function openEditor(group, onSaved) {
    const isNew = !group;
    const g = group || { id: '', name: '', builtin: false, algorithm: 'cheapest', members: [],
      requirements: { tools: true }, enabled: true };
    let algorithm = g.algorithm || 'cheapest';
    let pool = !g.members || !g.members.length;
    let minContext = (g.requirements || {}).minContextTokens || 0;
    const nameIn = h('input', { class: 'input', type: 'text', value: g.name, maxlength: '128',
      placeholder: 'e.g. My coding mix', 'aria-label': 'Group name' });
    const idIn = h('input', { class: 'input', type: 'text', value: g.id, disabled: !isNew,
      placeholder: 'auto from name', 'aria-label': 'Group id', autocomplete: 'off', spellcheck: false });
    if (isNew) nameIn.addEventListener('input', () => {
      if (!idIn.dataset.touched) idIn.value = slugify(nameIn.value);
    });
    idIn.addEventListener('input', () => { idIn.dataset.touched = '1'; });
    const errorEl = h('p', { class: 'settings-note routing-editor-error', 'data-type': 'error',
      role: 'alert', hidden: true });
    const showError = (msg) => {
      errorEl.hidden = !msg;
      errorEl.textContent = msg || '';
      if (msg) errorEl.scrollIntoView({ block: 'nearest' });
    };
    const algoHintEl = h('p', { class: 'field-hint' });
    const algoRow = h('div', { class: 'routing-chip-row', role: 'group', 'aria-label': 'Algorithm' });
    const paintAlgo = () => {
      algoRow.replaceChildren(...ALGORITHMS.map(([id, label]) =>
        h('button', { type: 'button', class: 'btn btn-default btn-sm choice-chip' + (algorithm === id ? ' is-active' : ''),
          'aria-pressed': String(algorithm === id),
          onclick: () => { algorithm = id; paintAlgo(); } }, label)));
      algoHintEl.textContent = algoHint(algorithm) + '.';
    };
    const req = g.requirements || {};
    const mkToggle = (label, checked) => {
      const input = h('input', { type: 'checkbox', class: 'switch', role: 'switch', checked: !!checked });
      return { input, el: h('label', { class: 'routing-toggle' }, input, label) };
    };
    const tTools = mkToggle('Needs tools', req.tools);
    const tVision = mkToggle('Needs vision', req.vision);
    const tReason = mkToggle('Needs reasoning', req.reasoning);
    const tEnabled = mkToggle('Group enabled', g.enabled !== false);
    const ctxRow = h('div', { class: 'routing-chip-row', role: 'group', 'aria-label': 'Minimum context' });
    const paintCtx = () => {
      ctxRow.replaceChildren(...[0, 32000, 64000, 128000, 200000, 500000, 1000000].map((n) =>
        h('button', { type: 'button', class: 'btn btn-default btn-sm choice-chip' + (minContext === n ? ' is-active' : ''),
          'aria-pressed': String(minContext === n),
          onclick: () => { minContext = n; paintCtx(); } },
          n ? '≥' + fmtCtx(n).replace(' ctx', '') : 'Any context')));
    };
    const membersEl = h('div', { class: 'routing-members' });
    const poolRow = h('div', { class: 'routing-chip-row', role: 'group', 'aria-label': 'Member pool' });
    const membersHint = h('p', { class: 'field-hint' });
    let catalog = modelsCache;
    const syncPool = () => {
      poolRow.replaceChildren(
        h('button', { type: 'button', class: 'btn btn-default btn-sm choice-chip' + (pool ? ' is-active' : ''),
          'aria-pressed': String(pool), onclick: () => { pool = true; syncPool(); } },
          'All-connected pool'),
        h('button', { type: 'button', class: 'btn btn-default btn-sm choice-chip' + (!pool ? ' is-active' : ''),
          'aria-pressed': String(!pool), onclick: () => { pool = false; syncPool(); } },
          'Specific members'));
      membersEl.hidden = pool;
      addMemberBtn.hidden = pool;
      membersHint.textContent = pool
        ? 'Every connected account and its dynamic catalog can serve this group. Connect a provider and it joins automatically.'
        : 'Only these provider + account + model members can serve this group. Blank model = that provider’s whole catalog. Use ↑ ↓ to change priority order.';
    };
    const moveMember = (row, dir) => {
      const rows = [...membersEl.children];
      const at = rows.indexOf(row);
      const to = at + dir;
      if (to < 0 || to >= rows.length) return;
      const other = rows[to];
      const pA = row.priorityValue(); const pB = other.priorityValue();
      row.setPriority(pB); other.setPriority(pA);
      if (dir < 0) membersEl.insertBefore(row, other);
      else membersEl.insertBefore(other, row);
      row.querySelector('.routing-member-move')?.focus();
    };
    const addMember = (member) => membersEl.append(memberRow(
      member || { provider: 'openrouter', priority: membersEl.children.length }, catalog,
      { onMove: moveMember, onChange: () => showError('') }));
    (g.members || []).forEach(addMember);
    const addMemberBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm',
      onclick: () => { pool = false; syncPool(); addMember(); } }, '+ Add member');
    loadModels(false).then((c) => {
      catalog = c;
      const current = [...membersEl.children].map((r) => r.read());
      membersEl.replaceChildren();
      current.forEach(addMember);
    }).catch(() => {});
    paintAlgo(); paintCtx();
    let dialog = null;
    const save = h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: async () => {
      const name = nameIn.value.trim();
      const id = isNew ? (idIn.value.trim() || slugify(name)) : g.id;
      const requirements = { tools: tTools.input.checked, vision: tVision.input.checked,
        reasoning: tReason.input.checked };
      if (minContext) requirements.minContextTokens = minContext;
      const payload = { id, name, builtin: !!g.builtin, algorithm,
        members: pool ? [] : [...membersEl.children].map((r) => r.read()),
        requirements, enabled: tEnabled.input.checked };
      const problem = validateGroupDraft({ ...payload, pool, isNew },
        (groupsCache?.groups || []).map((x) => x.id));
      if (problem) { showError(problem); return; }
      showError('');
      save.disabled = true;
      save.textContent = 'Saving…';
      try {
        await groupAction(isNew ? 'create-group' : 'update-group', { group: payload });
        toast('Group “' + name + '” saved.', { type: 'success' });
        onSaved && onSaved();
        if (dialog) dialog.close();
      } catch (e) {
        showError(e?.message || String(e));
        save.disabled = false;
        save.textContent = isNew ? 'Create group' : 'Save group';
      }
    } }, isNew ? 'Create group' : 'Save group');
    const previewBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm',
      disabled: isNew, title: isNew ? 'Save the group first, then preview its route'
        : 'Preview the saved group (unsaved edits are not included)',
      onclick: () => openPreview(g) }, 'Preview route');
    const field = (label, control, hint) => h('div', { class: 'field' },
      h('label', { class: 'field-label' }, label), control,
      hint ? h('p', { class: 'field-hint' }, hint) : null);
    const body = h('div', { class: 'vault-screen routing-editor' },
      errorEl,
      field('Name', nameIn),
      field('Id', idIn, isNew ? 'Lowercase letters, digits, - and _.' : 'Builtin/custom id cannot change.'),
      field('Algorithm', h('div', null, algoRow, algoHintEl)),
      h('div', { class: 'routing-toggles' }, tTools.el, tVision.el, tReason.el, tEnabled.el),
      field('Minimum context', ctxRow, 'Unknown context never satisfies a minimum.'),
      field('Members', h('div', null, poolRow, membersHint)),
      membersEl,
      h('div', { class: 'row-actions routing-editor-actions' }, previewBtn, addMemberBtn, save));
    syncPool();
    dialog = openDialog({ title: isNew ? 'New routing group' : 'Edit group — ' + g.name,
      description: 'The engine stores the group; chat sends group:' + (g.id || '<id>')
        + ' and it resolves per request.',
      body, size: 'lg', align: 'top' });
    requestAnimationFrame(() => nameIn.focus({ preventScroll: true }));
    return dialog;
  }

  /* ---------- routing groups section (Settings + picker share rows) ---------- */
  function groupRow(group, opts) {
    opts = opts || {};
    const cur = parseProviderString(currentProvider());
    const inUse = cur.kind === 'group' && cur.id === group.id;
    const disabled = group.enabled === false;
    const refresh = opts.refresh || (() => {});
    const main = h('button', { type: 'button', class: 'routing-group-main',
      disabled: disabled && !opts.allowDisabledTap,
      'aria-label': (inUse ? 'In use: ' : 'Use group ') + group.name
        + (disabled ? ' (disabled)' : ''),
      onclick: () => {
        if (disabled) { toast('Group “' + group.name + '” is disabled. Enable it from More.', { type: 'error' }); return; }
        selectGroup(group);
        opts.onSelect && opts.onSelect(group);
        refresh();
      } },
      h('span', { class: 'vault-row-text' },
        h('span', { class: 'vault-row-name routing-group-name' },
          h('span', { class: 'truncate' }, group.name),
          h('span', { class: 'chip chip-muted' }, group.builtin ? 'builtin' : 'custom'),
          disabled ? h('span', { class: 'chip routing-chip-warn' }, 'disabled') : null,
          inUse ? h('span', { class: 'chip' }, 'In use') : null),
        h('span', { class: 'vault-row-sub' }, groupSummary(group) + ' · group:' + group.id)),
      inUse ? icon('check', 'routing-group-check') : icon('chevron-right', 'chevron-end'));
    const moreBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm',
      'aria-haspopup': 'listbox', 'aria-expanded': 'false',
      onclick: () => groupMoreMenu(moreBtn, group, refresh) }, 'More');
    return h('li', { class: 'vault-row routing-group-row' + (disabled ? ' is-disabled' : ''),
      'data-group-id': group.id },
      main,
      h('div', { class: 'vault-row-actions routing-group-actions' },
        h('button', { type: 'button', class: 'btn btn-outline btn-sm',
          onclick: () => openPreview(group) }, 'Preview'),
        h('button', { type: 'button', class: 'btn btn-outline btn-sm',
          onclick: () => openEditor(group, refresh) }, 'Edit'),
        moreBtn));
  }
  function panelSection() {
    const wrap = h('section', { class: 'routing-panel', 'aria-label': 'Auto-routing groups' });
    const listEl = h('ul', { class: 'vault-list routing-groups' });
    const statusEl = h('p', { class: 'field-hint routing-panel-status', role: 'status' },
      'Loading routing groups…');
    let groups = null;
    let loadError = '';
    const paint = () => {
      if (groups === null) {
        statusEl.textContent = 'Loading routing groups…';
        listEl.replaceChildren(h('li', { class: 'vault-row account-empty', 'aria-hidden': 'true' },
          h('div', { class: 'vault-row-text' },
            h('p', { class: 'skeleton-line' }), h('p', { class: 'skeleton-line is-short' }))));
        return;
      }
      if (loadError) {
        statusEl.textContent = '';
        listEl.replaceChildren(h('li', { class: 'vault-row account-empty' },
          h('div', { class: 'vault-row-text' },
            h('p', { class: 'vault-row-name' }, 'Auto-routing unavailable'),
            h('p', { class: 'vault-row-sub' }, loadError)),
          h('div', { class: 'vault-row-actions' },
            h('button', { type: 'button', class: 'btn btn-default btn-sm',
              onclick: () => refresh(true) }, 'Retry'))));
        return;
      }
      if (!groups.length) {
        statusEl.textContent = '';
        listEl.replaceChildren(h('li', { class: 'vault-row account-empty' },
          h('div', { class: 'vault-row-text' },
            h('p', { class: 'vault-row-name' }, 'No routing groups yet'),
            h('p', { class: 'vault-row-sub' },
              'Create one to route across your connected accounts by price, speed or priority.'))));
        return;
      }
      statusEl.textContent = groups.length + ' groups · tap a group to use it for your next message; '
        + 'the engine picks a candidate per request and falls back on quota/auth errors.';
      listEl.replaceChildren(...groups.map((g) => groupRow(g, { refresh: () => refresh(true) })));
    };
    const refresh = async (force) => {
      try {
        groups = (await loadGroups(force)).groups;
        loadError = '';
      } catch (e) {
        groups = [];
        loadError = 'The engine did not return routing groups. ' + (e?.message || e);
      }
      paint();
    };
    wrap.append(
      h('div', { class: 'provider-group-label routing-panel-head' },
        h('span', null, 'Auto-routing groups'),
        h('span', { class: 'routing-panel-actions' },
          h('button', { type: 'button', class: 'btn btn-outline btn-sm',
            onclick: () => refresh(true) }, 'Refresh'),
          h('button', { type: 'button', class: 'btn btn-default btn-sm',
            onclick: () => openEditor(null, () => refresh(true)) }, '+ New group'))),
      h('p', { class: 'field-hint' },
        'A group is a routing policy over your connected accounts. Prices and capabilities come '
        + 'from each provider’s catalog; unknown stays labelled unknown.'),
      statusEl, listEl);
    paint();
    refresh(false);
    wrap.refresh = refresh;
    return wrap;
  }

  /* ---------- model picker (bottom sheet on phones) ---------- */
  function openPicker(trigger, fallback) {
    const settings = appRef.settings;
    if (!appRef.chat.ready) { fallback(trigger); return; }
    openPopover(trigger, (el, close) => {
      const cur0 = parseProviderString(currentProvider());
      let tab = cur0.kind === 'group' ? 'groups' : 'models';
      let drill = null; // { provider, accountId: null|id, accountLabel }
      let expandedKey = '';
      let groups = groupsCache ? groupsCache.groups : null;
      let groupsError = '';
      let catalog = modelsCache; // null = loading
      let catalogError = '';
      let picks = loadPicks();
      const filters = { query: '', tools: false, vision: false, reasoning: false,
        free: false, minContext: 0, format: '', provider: '' };
      const list = h('div', { class: 'model-popover-list scroll-thin routing-picker-list',
        role: 'listbox', 'aria-label': 'Models and routing groups' });
      const status = h('div', { class: 'menu-label routing-picker-status', role: 'status', hidden: true });
      const searchInput = h('input', { type: 'search', class: 'input',
        placeholder: 'Search provider, account or model',
        'aria-label': 'Search provider, account and model', autocomplete: 'off', spellcheck: false,
        oninput: () => { filters.query = searchInput.value.trim(); render(); },
        onkeydown: (e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.menu-item, .routing-row-main')?.focus(); }
          else if (e.key === 'Enter') { e.preventDefault(); list.querySelector('.menu-item:not([aria-disabled="true"]), .routing-row-main')?.click(); }
        } });
      const tabsEl = h('div', { class: 'routing-picker-tabs', role: 'tablist', 'aria-label': 'Picker sections' });
      const currentEl = h('div', { class: 'routing-picker-current' });
      const chipsEl = h('div', { class: 'routing-picker-chips' });

      const choose = (provider, model) => settings.set({ provider, model: model || '' });
      function selectPick(pick) {
        // Recent/favourite picks can outlive their account: never pin a
        // disabled or deleted account when the catalog knows better.
        if (pick.accountId) {
          const entry = entryOf(pick.provider);
          const accounts = (entry && entry.accounts) || [];
          if (accounts.length) {
            const account = accounts.find((a) => a.id === pick.accountId);
            if (!account) {
              toast('That account no longer exists. Pick another account.', { type: 'error' });
              return;
            }
            if (!account.enabled) {
              toast('That account is disabled. Enable it in Settings, or pick Any account.', { type: 'error' });
              return;
            }
          }
        }
        picks = recordRecent(pick);
        if (pick.accountId) {
          selectProviderString(pinString(pick.provider, pick.accountId, pick.model),
            providerLabel(pick.provider) + ' · ' + (pick.accountLabel || pick.accountId) + ' · ' + pick.model);
        } else {
          choose(pick.provider, pick.model);
          toast(providerLabel(pick.provider) + ' · ' + pick.model
            + ' selected (any account). It applies to your next message.', { type: 'success' });
        }
        close(true);
      }
      function entries() {
        const out = [...(catalog || [])];
        const seen = new Set(out.map((e) => e.provider));
        for (const p of settings.orderedProviders()) {
          if (!p.needsKey || seen.has(p.id)) continue;
          if (settings.status(p.id) !== 'connected') continue;
          out.push({ provider: p.id, accounts: [], models: settings.modelsFor(p.id), fallback: true });
        }
        return out;
      }
      const entryOf = (provider) => entries().find((e) => e.provider === provider);
      const modelFree = (m) => m.isFree === true
        || (m.inputPricePerMillionUsd === 0 && m.outputPricePerMillionUsd === 0);
      const matches = (provider, m, accountLabels) => {
        if (filters.free && !modelFree(m)) return false;
        if (modelMatches(provider, m, { ...filters, query: '' }) === false) return false;
        const q = filters.query.toLowerCase();
        if (!q) return true;
        const hay = (provider + ' ' + providerLabel(provider) + ' ' + m.id + ' '
          + (m.name || '') + ' ' + (accountLabels || []).join(' ')).toLowerCase();
        return hay.includes(q);
      };
      const head = (label, action) => h('div', { class: 'menu-label routing-list-head' },
        h('span', { class: 'truncate' }, label), action || null);
      const emptyState = (title, sub, actionLabel, actionFn) => h('div', { class: 'routing-empty' },
        h('p', { class: 'routing-empty-title' }, title),
        h('p', { class: 'field-hint' }, sub),
        actionLabel ? h('button', { type: 'button', class: 'btn btn-outline btn-sm',
          onclick: actionFn }, actionLabel) : null);
      const loadingRows = (label) => h('div', { class: 'routing-loading', role: 'status' },
        h('p', { class: 'field-hint' }, label),
        h('p', { class: 'skeleton-line' }), h('p', { class: 'skeleton-line is-short' }),
        h('p', { class: 'skeleton-line' }));

      function starButton(pick) {
        const on = isFavourite(picks, pick);
        return h('button', { type: 'button',
          class: 'btn btn-ghost btn-sm routing-star' + (on ? ' is-on' : ''),
          'aria-pressed': String(on),
          'aria-label': (on ? 'Remove favourite ' : 'Favourite ') + pick.model,
          title: on ? 'Remove from favourites' : 'Add to favourites',
          onclick: (e) => {
            e.stopPropagation();
            const out = toggleFavourite(pick);
            picks = out.picks;
            render();
          } }, on ? '★' : '☆');
      }
      function modelRow(entry, m, opts) {
        opts = opts || {};
        const cur = parseProviderString(currentProvider());
        const accountId = opts.accountId || null;
        const selected = accountId
          ? cur.kind === 'pin' && cur.provider === entry.provider
            && cur.accountId === accountId && cur.model === m.id
          : (cur.kind === 'provider' && cur.id === entry.provider && settings.get('model') === m.id)
            || (cur.kind === 'pin' && cur.provider === entry.provider && !cur.accountId && cur.model === m.id);
        const pick = { provider: entry.provider, accountId,
          accountLabel: opts.accountLabel || '', model: m.id };
        const sub = [opts.showProvider ? providerLabel(entry.provider) : '',
          accountId ? (opts.accountLabel || accountId) : 'Any account',
          capChips(entry.provider, m).join(' · '), priceLabel(m, entry.provider)].filter(Boolean).join(' · ');
        const main = menuItem({ label: m.id, sub, checked: selected, role: 'option',
          attrs: { 'data-provider': entry.provider, 'data-model': m.id,
            'data-account': accountId || '' },
          onSelect: () => {
            if (opts.disabledAccount) {
              toast('That account is disabled. Enable it above, or pick Any account.', { type: 'error' });
              return;
            }
            selectPick(pick);
          } }, () => {});
        main.classList.add('routing-model-main');
        const kids = [h('div', { class: 'routing-model-line' }, main, starButton(pick))];
        if (opts.expandable && (entry.accounts || []).length) {
          const key = entry.provider + '/' + m.id;
          const acctBtn = h('button', { type: 'button', class: 'btn btn-default btn-sm routing-account-btn',
            'aria-expanded': String(expandedKey === key),
            onclick: (e) => {
              e.stopPropagation();
              expandedKey = expandedKey === key ? '' : key;
              render();
            } }, 'Account…');
          kids[0].append(acctBtn);
          if (expandedKey === key) {
            kids.push(h('div', { class: 'routing-account-rows' },
              h('div', { class: 'routing-chip-row' },
                h('button', { type: 'button', class: 'btn btn-default btn-sm choice-chip',
                  onclick: () => selectPick({ ...pick, accountId: null, accountLabel: '' }) },
                  'Any account (rotate)'),
                ...(entry.accounts || []).map((a) =>
                  h('button', { type: 'button',
                    class: 'btn btn-default btn-sm choice-chip' + (a.enabled ? '' : ' is-disabled-chip'),
                    disabled: !a.enabled,
                    title: a.enabled ? 'Pin ' + a.label : a.label + ' is disabled — enable it in Settings',
                    onclick: () => selectPick({ ...pick, accountId: a.id, accountLabel: a.label }) },
                    a.label + (a.enabled ? '' : ' (disabled)'))))));
          }
        }
        return h('div', { class: 'routing-model-row' }, ...kids);
      }
      function pickRow(pick, section) {
        const cur = parseProviderString(currentProvider());
        const selected = pick.accountId
          ? cur.kind === 'pin' && cur.provider === pick.provider
            && cur.accountId === pick.accountId && cur.model === pick.model
          : cur.kind === 'provider' && cur.id === pick.provider && settings.get('model') === pick.model;
        const main = menuItem({
          label: pick.model,
          sub: providerLabel(pick.provider) + ' · '
            + (pick.accountId ? (pick.accountLabel || pick.accountId) : 'Any account')
            + ' · ' + section,
          checked: selected, role: 'option',
          attrs: { 'data-provider': pick.provider, 'data-model': pick.model },
          onSelect: () => selectPick(pick),
        }, () => {});
        main.classList.add('routing-model-main');
        return h('div', { class: 'routing-model-row' },
          h('div', { class: 'routing-model-line' }, main, starButton(pick)));
      }
      function addAccount(entry) {
        const label = 'Account ' + ((entry.accounts || []).length + 1);
        const oauth = (window.__oauthProviders?.LIST || []).find((p) => p.id === entry.provider);
        const web = (window.__webCookieProviders?.LIST || []).find((p) => p.id === entry.provider);
        if (oauth) window.__oauthProviders.connect(oauth, { add: true, label });
        else if (web) window.__webCookieProviders.connect(web, { add: true, label });
        else appRef.openSettings('providers', entry.provider);
      }

      function renderCurrent() {
        const raw = currentProvider();
        const label = settings.modelLabel ? settings.modelLabel() : raw;
        const kind = raw === 'auto' ? 'Auto' : raw.startsWith('group:') ? 'Group'
          : raw.startsWith('pin:') ? 'Pinned account' : 'Provider';
        setChildren(currentEl,
          h('span', { class: 'routing-current-text' },
            h('span', { class: 'routing-current-label' }, 'Next message'),
            h('span', { class: 'truncate routing-current-value', title: settings.selectionTitle?.() || label }, label),
            h('span', { class: 'chip chip-muted' }, kind)),
          raw === 'auto' ? null : h('button', { type: 'button',
            class: 'btn btn-ghost btn-sm routing-clear-selection',
            onclick: () => { choose('auto', ''); toast('Selection cleared. Free Router will be used.', { type: 'success' }); render(); } },
            'Clear'));
      }
      function renderTabs() {
        tabsEl.replaceChildren(...[['auto', 'Auto'], ['groups', 'Groups'], ['models', 'Models']]
          .map(([id, label]) => h('button', { type: 'button', role: 'tab',
            class: 'routing-picker-tab' + (tab === id ? ' is-active' : ''),
            'aria-selected': String(tab === id),
            onclick: () => { tab = id; if (id !== 'models') drill = null; render(); list.scrollTop = 0; } }, label)));
      }
      function renderChips() {
        if (tab !== 'models') { chipsEl.replaceChildren(); chipsEl.hidden = true; return; }
        chipsEl.hidden = false;
        const toggle = (key, label) => h('button', { type: 'button',
          class: 'btn btn-default btn-sm choice-chip' + (filters[key] ? ' is-active' : ''),
          'aria-pressed': String(!!filters[key]),
          onclick: () => { filters[key] = !filters[key]; render(); } }, label);
        const ctxChip = (n, label) => h('button', { type: 'button',
          class: 'btn btn-default btn-sm choice-chip' + (filters.minContext === n ? ' is-active' : ''),
          'aria-pressed': String(filters.minContext === n),
          onclick: () => { filters.minContext = n; render(); } }, label);
        const fmtChip = (f, label) => h('button', { type: 'button',
          class: 'btn btn-default btn-sm choice-chip' + (filters.format === f ? ' is-active' : ''),
          'aria-pressed': String(filters.format === f),
          onclick: () => { filters.format = f; render(); } }, label);
        chipsEl.replaceChildren(
          h('div', { class: 'routing-chip-row routing-chip-scroll', role: 'group', 'aria-label': 'Capability filters' },
            toggle('tools', 'Tools'), toggle('vision', 'Vision'),
            toggle('reasoning', 'Reasoning'), toggle('free', 'Free')),
          h('div', { class: 'routing-chip-row routing-chip-scroll', role: 'group', 'aria-label': 'Context and format filters' },
            ctxChip(0, 'Any ctx'), ctxChip(64000, '≥64k'), ctxChip(128000, '≥128k'),
            ctxChip(200000, '≥200k'), ctxChip(1000000, '≥1M'),
            fmtChip('', 'Any format'), fmtChip('openai', 'OpenAI'),
            fmtChip('anthropic', 'Anthropic'), fmtChip('gemini', 'Gemini'), fmtChip('web', 'Web')));
      }

      function autoChildren() {
        const q = filters.query.toLowerCase();
        const kids = [];
        if (!q || 'free router auto'.includes(q)) {
          const auto = typeof agentProvider === 'function'
            ? agentProvider('auto') : { label: 'Free Router', sub: '' };
          const main = menuItem({ label: 'Free Router (auto)',
            sub: (auto.sub || 'Verified free models only') + ' · no account needed',
            checked: currentProvider() === 'auto', role: 'option',
            attrs: { 'data-provider': 'auto' },
            onSelect: () => { choose('auto', ''); close(true); } }, () => {});
          kids.push(head('Auto'), main);
          kids.push(h('p', { class: 'field-hint routing-auto-note' },
            'Auto tries verified free routes only. For your own accounts, use Groups '
            + '(routing policy) or Models (exact provider, account and model).'));
          kids.push(h('div', { class: 'routing-auto-actions' },
            h('button', { type: 'button', class: 'btn btn-outline btn-sm',
              onclick: () => { tab = 'groups'; render(); } }, 'Routing groups'),
            h('button', { type: 'button', class: 'btn btn-outline btn-sm',
              onclick: () => { tab = 'models'; render(); } }, 'Choose a model')));
        }
        const fav = picks.favourites.filter((x) => !q
          || (x.provider + x.model + (x.accountLabel || '')).toLowerCase().includes(q));
        if (fav.length) kids.push(head('Favourites'), ...fav.map((x) => pickRow(x, 'favourite')));
        const recent = picks.recent.filter((x) => !q
          || (x.provider + x.model + (x.accountLabel || '')).toLowerCase().includes(q));
        if (recent.length) kids.push(head('Recent'), ...recent.map((x) => pickRow(x, 'recent')));
        if (!kids.length)
          kids.push(emptyState('Nothing matches', 'Clear the search, or browse Models.',
            'Clear search', () => { searchInput.value = ''; filters.query = ''; render(); }));
        return kids;
      }
      function groupChildren() {
        const q = filters.query.toLowerCase();
        const kids = [h('div', { class: 'routing-groups-head' },
          head('Auto-routing groups'),
          h('button', { type: 'button', class: 'btn btn-default btn-sm',
            onclick: () => openEditor(null, () => reloadGroups()) }, '+ New group'))];
        if (groups === null) { kids.push(loadingRows('Loading routing groups…')); return kids; }
        if (groupsError) {
          kids.push(emptyState('Groups unavailable', groupsError, 'Retry', () => reloadGroups()));
          return kids;
        }
        const shown = groups.filter((g) => !q
          || (g.name + ' ' + g.id + ' ' + g.algorithm).toLowerCase().includes(q));
        if (!shown.length) {
          kids.push(emptyState(q ? 'No groups match' : 'No routing groups yet',
            q ? 'Try another search.' : 'Create a group to route across connected accounts.',
            q ? 'Clear search' : 'New group',
            q ? () => { searchInput.value = ''; filters.query = ''; render(); }
              : () => openEditor(null, () => reloadGroups())));
          return kids;
        }
        const ul = h('ul', { class: 'vault-list routing-groups routing-picker-groups' },
          ...shown.map((g) => groupRow(g, {
            refresh: () => reloadGroups(),
            onSelect: () => close(true),
          })));
        kids.push(ul);
        return kids;
      }
      function providerRow(entry) {
        const cur = parseProviderString(currentProvider());
        const inUse = (cur.kind === 'provider' && cur.id === entry.provider)
          || (cur.kind === 'pin' && cur.provider === entry.provider);
        const accounts = entry.accounts || [];
        const enabled = accounts.filter((a) => a.enabled).length;
        const statusText = typeof AGENT_PROVIDERS !== 'undefined'
          && AGENT_PROVIDERS.some((p) => p.id === entry.provider)
          ? settings.statusLabel(entry.provider) : '';
        const sub = [statusText,
          accounts.length ? accounts.length + ' account(s)' + (enabled < accounts.length
            ? ' · ' + (accounts.length - enabled) + ' disabled' : '') : 'Any account',
          (entry.models || []).length + ' model(s)',
          entry.catalogError ? 'catalog: ' + entry.catalogError : '',
          entry.fallback ? 'saved model list' : ''].filter(Boolean).join(' · ');
        const mark = typeof agentProvider === 'function'
          ? agentProvider(entry.provider).mark : '?';
        return h('button', { type: 'button', class: 'routing-row-main routing-provider-row',
          'data-provider': entry.provider,
          'aria-label': providerLabel(entry.provider) + ', ' + sub,
          onclick: () => {
            drill = { provider: entry.provider, accountId: null, accountLabel: '' };
            expandedKey = '';
            render();
            list.scrollTop = 0;
            list.querySelector('.routing-drill-back')?.focus({ preventScroll: true });
          } },
          h('span', { class: 'provider-mark', 'aria-hidden': 'true' }, mark),
          h('span', { class: 'vault-row-text' },
            h('span', { class: 'vault-row-name routing-group-name' },
              h('span', { class: 'truncate' }, providerLabel(entry.provider)),
              inUse ? h('span', { class: 'chip' }, 'In use') : null),
            h('span', { class: 'vault-row-sub' }, sub)),
          icon('chevron-right', 'chevron-end'));
      }
      function drillChildren(entry) {
        const kids = [];
        const accounts = entry.accounts || [];
        const selectedAccount = accounts.find((a) => a.id === drill.accountId) || null;
        kids.push(h('div', { class: 'routing-drill-head' },
          h('button', { type: 'button', class: 'btn btn-ghost btn-sm routing-drill-back',
            onclick: () => { drill = null; render(); list.scrollTop = 0; } }, '‹ Providers'),
          h('span', { class: 'routing-drill-title truncate' }, providerLabel(entry.provider))));
        // Account chips: Any (rotate) first, then every account incl.
        // disabled (labelled), then Add account. Provider tap -> account
        // chip tap -> model tap = specific account+model in 3 taps.
        kids.push(h('div', { class: 'routing-chip-row routing-chip-scroll routing-account-chips',
          role: 'group', 'aria-label': 'Account' },
          h('button', { type: 'button',
            class: 'btn btn-default btn-sm choice-chip' + (!drill.accountId ? ' is-active' : ''),
            'aria-pressed': String(!drill.accountId),
            onclick: () => { drill.accountId = null; drill.accountLabel = ''; render(); } },
            'Any account (rotate)'),
          ...accounts.map((a) => h('button', { type: 'button',
            class: 'btn btn-default btn-sm choice-chip'
              + (drill.accountId === a.id ? ' is-active' : '')
              + (a.enabled ? '' : ' is-disabled-chip'),
            'aria-pressed': String(drill.accountId === a.id),
            title: a.enabled ? 'Pin ' + a.label : a.label + ' is disabled',
            onclick: () => { drill.accountId = a.id; drill.accountLabel = a.label; render(); } },
            a.label + (a.enabled ? '' : ' (disabled)'))),
          h('button', { type: 'button', class: 'btn btn-outline btn-sm choice-chip',
            onclick: () => addAccount(entry) }, '+ Add account')));
        if (selectedAccount && !selectedAccount.enabled) {
          kids.push(h('div', { class: 'routing-account-warning', role: 'alert' },
            h('span', null, '“' + selectedAccount.label + '” is disabled, so it cannot serve a request.'),
            h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: async () => {
              try {
                await MultiAccounts.cmd('enable', entry.provider, { id: selectedAccount.id });
                toast('Account enabled.', { type: 'success' });
                await reloadCatalog(true);
              } catch (e) { errToast(e); }
            } }, 'Enable account')));
        }
        if (entry.catalogError)
          kids.push(h('p', { class: 'field-hint' },
            'Catalog note: ' + entry.catalogError + ' Saved/typed models still work.'));
        const labels = accounts.map((a) => a.label);
        const models = (entry.models || []).filter((m) => matches(entry.provider, m, labels));
        const q = filters.query;
        const exact = (entry.models || []).some((m) => m.id.toLowerCase() === q.toLowerCase());
        if (!models.length && !q) {
          kids.push(emptyState('No models listed',
            'Load the catalog, add an account, or type a model id in search.',
            'Refresh catalog', () => reloadCatalog(true)));
        } else if (!models.length && q && exact) {
          kids.push(emptyState('Model filtered out',
            'It exists, but the capability filters hide it.', 'Clear filters', clearFilters));
        }
        kids.push(...models.slice(0, 160).map((m) => modelRow(entry, m, {
          accountId: drill.accountId, accountLabel: drill.accountLabel,
          disabledAccount: !!(selectedAccount && !selectedAccount.enabled),
        })));
        if (models.length > 160)
          kids.push(h('div', { class: 'menu-label' },
            (models.length - 160) + ' more models. Use search or filters.'));
        if (q && !exact) {
          const typed = q;
          const item = menuItem({
            label: 'Use “' + typed + '” with ' + providerLabel(entry.provider)
              + (drill.accountId ? ' · ' + drill.accountLabel : ' · any account'),
            icon: 'plus', role: 'option',
            onSelect: () => {
              if (selectedAccount && !selectedAccount.enabled) {
                toast('That account is disabled. Enable it above, or pick Any account.', { type: 'error' });
                return;
              }
              selectPick({ provider: entry.provider,
                accountId: drill.accountId, accountLabel: drill.accountLabel, model: typed });
            },
          }, () => {});
          item.classList.add('is-action');
          kids.push(item);
        }
        return kids;
      }
      function clearFilters() {
        filters.tools = filters.vision = filters.reasoning = filters.free = false;
        filters.minContext = 0; filters.format = '';
        render();
      }
      function modelChildren() {
        const kids = [];
        const all = entries();
        if (drill) {
          const entry = entryOf(drill.provider);
          if (entry) return drillChildren(entry);
          drill = null;
        }
        const q = filters.query.toLowerCase();
        if (catalog === null && !all.length) {
          kids.push(loadingRows('Loading model catalogs…'));
          return kids;
        }
        if (catalogError)
          kids.push(h('div', { class: 'routing-account-warning', role: 'alert' },
            h('span', null, 'Dynamic catalog unavailable: ' + catalogError),
            h('button', { type: 'button', class: 'btn btn-default btn-sm',
              onclick: () => reloadCatalog(true) }, 'Retry')));
        if (q) {
          // Flat search across provider / account / model.
          const provHits = all.filter((e) => (e.provider + ' ' + providerLabel(e.provider))
            .toLowerCase().includes(q));
          if (provHits.length) kids.push(head('Providers'), ...provHits.map(providerRow));
          const acctHits = [];
          for (const e of all) for (const a of e.accounts || [])
            if (a.label.toLowerCase().includes(q)) acctHits.push([e, a]);
          if (acctHits.length) {
            kids.push(head('Accounts'), ...acctHits.map(([e, a]) =>
              h('button', { type: 'button', class: 'routing-row-main routing-provider-row',
                onclick: () => {
                  drill = { provider: e.provider, accountId: a.id, accountLabel: a.label };
                  render();
                  list.scrollTop = 0;
                } },
                h('span', { class: 'vault-row-text' },
                  h('span', { class: 'vault-row-name' },
                    a.label + (a.enabled ? '' : ' (disabled)')),
                  h('span', { class: 'vault-row-sub' },
                    providerLabel(e.provider) + ' · tap to choose its model')),
                icon('chevron-right', 'chevron-end'))));
          }
          let shown = 0; let hidden = 0;
          const modelKids = [];
          for (const e of all) {
            const labels = (e.accounts || []).map((a) => a.label);
            for (const m of e.models || []) {
              if (!matches(e.provider, m, labels)) continue;
              if (shown >= 120) { hidden++; continue; }
              shown++;
              modelKids.push(modelRow(e, m, { showProvider: true, expandable: true }));
            }
          }
          if (modelKids.length) kids.push(head('Models'), ...modelKids);
          if (hidden) kids.push(h('div', { class: 'menu-label' },
            hidden + ' more. Use the filters or keep typing.'));
          if (!kids.length || (kids.length === 1 && catalogError)) {
            kids.push(emptyState('No provider, account or model matches',
              'Check the spelling, clear filters, or connect another provider.',
              'Clear search', () => { searchInput.value = ''; filters.query = ''; render(); }));
          }
          return kids;
        }
        const fav = picks.favourites;
        if (fav.length) kids.push(head('Favourites'), ...fav.map((x) => pickRow(x, 'favourite')));
        const recent = picks.recent;
        if (recent.length) kids.push(head('Recent'), ...recent.map((x) => pickRow(x, 'recent')));
        if (!all.length) {
          kids.push(emptyState('No connected provider yet',
            'Connect an API key, OAuth account or web cookie, then its models appear here.',
            'Manage providers', () => appRef.openSettings('providers')));
          return kids;
        }
        kids.push(head('Providers — tap one, then account, then model'));
        kids.push(...all.map(providerRow));
        return kids;
      }
      function render() {
        renderCurrent();
        renderTabs();
        renderChips();
        const kids = tab === 'auto' ? autoChildren()
          : tab === 'groups' ? groupChildren() : modelChildren();
        list.replaceChildren(...kids);
        status.hidden = true;
        status.textContent = '';
      }
      async function reloadGroups() {
        try {
          groups = (await loadGroups(true)).groups;
          groupsError = '';
        } catch (e) {
          groups = [];
          groupsError = e?.message || String(e);
        }
        render();
      }
      async function reloadCatalog(force) {
        try {
          catalog = await loadModels(force);
          catalogError = '';
        } catch (e) {
          catalog = catalog || [];
          catalogError = e?.message || String(e);
        }
        render();
      }
      render();
      el.append(currentEl, tabsEl,
        h('div', { class: 'model-popover-search' }, icon('search'), searchInput),
        chipsEl, list, status,
        h('div', { class: 'model-popover-footer routing-picker-footer' },
          menuItem({ label: 'Manage providers…', icon: 'settings', role: null,
            onSelect: () => appRef.openSettings('providers') }, close),
          h('button', { type: 'button', class: 'btn btn-ghost btn-sm routing-refresh-catalog',
            onclick: () => { reloadCatalog(true); reloadGroups(); } }, 'Refresh')));
      el.addEventListener('keydown', (e) => {
        if (e.target === searchInput) return;
        if (e.key === 'ArrowUp' && doc.activeElement === list.querySelector('.menu-item, .routing-row-main')) {
          e.preventDefault(); searchInput.focus(); return;
        }
        if (typeof menuKeys === 'function') menuKeys(el, e);
      });
      const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      requestAnimationFrame(() => ((coarse ? null : searchInput)
        || list.querySelector('.menu-item[aria-selected="true"]')
        || list.querySelector('.routing-row-main, .menu-item'))
        ?.focus({ preventScroll: true }));
      loadGroups(false).then((c) => { groups = c.groups; render(); })
        .catch((e) => { groups = []; groupsError = e?.message || String(e); render(); });
      loadModels(false).then((c) => { catalog = c; catalogError = ''; render(); })
        .catch((e) => { catalog = []; catalogError = e?.message || String(e); render(); });
    }, { class: 'model-popover routing-picker', side: 'top', align: 'start',
      label: 'Choose auto, a routing group, or a model' });
  }

  function install(app) {
    appRef = app;
    if (app && typeof app.openModelPicker === 'function' && !app.__routingPicker) {
      const fallback = app.openModelPicker.bind(app);
      app.__routingPicker = true;
      app.openModelPicker = (trigger) => openPicker(trigger, fallback);
    }
    // Any connect/account/key change drops the cached catalog.
    if (typeof doc !== 'undefined' && doc.addEventListener && !install.__bound) {
      install.__bound = true;
      doc.addEventListener('providers-changed', () => invalidate());
    }
    if (app?.settings?.on && !install.__settingsBound) {
      install.__settingsBound = true;
      app.settings.on('change', (patch) => { if (patch && patch.auth) invalidate(); });
    }
    // Warm the group-name cache so the composer label can show the name.
    loadGroups(false).catch(() => {});
  }
  const api = { install, cmd, loadGroups, loadModels, invalidate, panelSection, openPreview,
    openEditor, openPicker, groupRow, choiceSheet, selectGroup, priceLabel, formatOf, capChips,
    modelMatches, candidateWhy, groupSummary, reqSummary, membersSummary, pinString,
    parseProviderString, slugify, algoLabel, validateGroupDraft, cloneDraft,
    loadPicks, recordRecent, toggleFavourite, ROUTABLE };
  if (typeof window !== 'undefined') window.__routing = api;
  return api;
})();
