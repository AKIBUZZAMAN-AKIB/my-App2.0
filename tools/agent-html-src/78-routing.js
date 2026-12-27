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
    'claude-code', 'cline', 'clinepass', 'codebuddy-cn', 'codex', 'cursor', 'devin-cli',
    'devin-desktop', 'github-copilot', 'ghe-copilot', 'grok-build', 'kimi-coding',
    'muse-code', 'openference', 'qoder', 'xai-oauth', 'zed-hosted'];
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
  /** Price text with provenance; unknown stays unknown, never "free". */
  function priceLabel(m) {
    const src = m.priceSource || null;
    const hasIn = typeof m.inputPricePerMillionUsd === 'number';
    const hasOut = typeof m.outputPricePerMillionUsd === 'number';
    if (hasIn && hasOut) {
      if (m.inputPricePerMillionUsd === 0 && m.outputPricePerMillionUsd === 0)
        return 'Free · price: ' + (src || 'server');
      return fmtPrice(m.inputPricePerMillionUsd) + ' in / ' + fmtPrice(m.outputPricePerMillionUsd)
        + ' out per 1M · price: ' + (src || 'server');
    }
    if (m.isFree === true) return 'Free · price: ' + (src || 'catalog');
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
    bits.push(priceLabel(c));
    if (typeof c.avgLatencyMs === 'number') bits.push('avg ' + (c.avgLatencyMs >= 10000
      ? (c.avgLatencyMs / 1000).toFixed(1) + 's' : Math.round(c.avgLatencyMs) + 'ms'));
    else bits.push('latency unmeasured');
    if (typeof c.successRate === 'number' && c.attempts)
      bits.push(Math.round(c.successRate * 100) + '% ok of ' + c.attempts);
    else bits.push('no history yet');
    if (c.coolingDown) bits.push('cooling down' + (c.cooldownUntil
      ? ' until ' + new Date(c.cooldownUntil * 1000).toLocaleTimeString() : ''));
    if (algorithm === 'cheapest' && !(typeof c.inputPricePerMillionUsd === 'number'))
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

  /* ---------- group editor ---------- */
  function memberRow(member, catalog, onRemove) {
    const provSel = h('select', { class: 'input routing-member-provider', 'aria-label': 'Member provider' },
      ...ROUTABLE.map((id) => h('option', { value: id, selected: id === member.provider }, providerLabel(id))));
    const acctSel = h('select', { class: 'input routing-member-account', 'aria-label': 'Member account' });
    const modelIn = h('input', { class: 'input routing-member-model', type: 'text',
      placeholder: 'Model id (blank = whole catalog)', value: member.model || '', autocomplete: 'off', spellcheck: false });
    const prioIn = h('input', { class: 'input routing-member-priority', type: 'number', step: '1',
      value: member.priority ?? 0, 'aria-label': 'Member priority (lower wins)' });
    const listId = 'routing-models-' + Math.random().toString(36).slice(2, 8);
    const dataList = h('datalist', { id: listId });
    modelIn.setAttribute('list', listId);
    const fill = () => {
      const entry = (catalog || []).find((p) => p.provider === provSel.value);
      const accounts = (entry && entry.accounts) || [];
      acctSel.replaceChildren(
        h('option', { value: '' }, accounts.length ? 'Any account' : 'Any account (none listed)'),
        ...accounts.map((a) => h('option', { value: a.id, selected: a.id === member.accountId },
          a.label + (a.enabled ? '' : ' (disabled)'))));
      if (member.accountId && !accounts.some((a) => a.id === member.accountId))
        acctSel.append(h('option', { value: member.accountId, selected: true }, member.accountId));
      dataList.replaceChildren(...((entry && entry.models) || []).map((m) => h('option', { value: m.id })));
    };
    provSel.addEventListener('change', fill);
    fill();
    const row = h('div', { class: 'routing-member' }, provSel, acctSel, modelIn, dataList,
      h('label', { class: 'routing-prio' }, 'Priority', prioIn),
      h('button', { type: 'button', class: 'btn btn-default btn-sm',
        onclick: () => { row.remove(); onRemove && onRemove(); } }, 'Remove'));
    row.read = () => {
      const m = { provider: provSel.value, priority: Number(prioIn.value) || 0 };
      if (acctSel.value) m.accountId = acctSel.value;
      if (modelIn.value.trim()) m.model = modelIn.value.trim();
      return m;
    };
    return row;
  }

  function openEditor(group, onSaved) {
    const isNew = !group;
    const g = group || { id: '', name: '', builtin: false, algorithm: 'cheapest', members: [],
      requirements: { tools: true }, enabled: true };
    const nameIn = h('input', { class: 'input', type: 'text', value: g.name, maxlength: '128',
      placeholder: 'e.g. My coding mix', 'aria-label': 'Group name' });
    const idIn = h('input', { class: 'input', type: 'text', value: g.id, disabled: !isNew,
      placeholder: 'auto from name', 'aria-label': 'Group id', autocomplete: 'off', spellcheck: false });
    if (isNew) nameIn.addEventListener('input', () => { if (!idIn.dataset.touched) idIn.value = slugify(nameIn.value); });
    idIn.addEventListener('input', () => { idIn.dataset.touched = '1'; });
    const algoSel = h('select', { class: 'input', 'aria-label': 'Algorithm' },
      ...ALGORITHMS.map(([id, label, hint]) =>
        h('option', { value: id, selected: id === g.algorithm }, label + ' — ' + hint)));
    const req = g.requirements || {};
    const mkToggle = (label, checked) => {
      const input = h('input', { type: 'checkbox', class: 'switch', role: 'switch', checked: !!checked });
      return { input, el: h('label', { class: 'routing-toggle' }, input, label) };
    };
    const tTools = mkToggle('Needs tools', req.tools);
    const tVision = mkToggle('Needs vision', req.vision);
    const tReason = mkToggle('Needs reasoning', req.reasoning);
    const ctxSel = h('select', { class: 'input', 'aria-label': 'Minimum context' },
      h('option', { value: '' }, 'Any context'),
      ...[32000, 64000, 128000, 200000, 500000, 1000000].map((n) =>
        h('option', { value: String(n), selected: req.minContextTokens === n }, 'At least ' + fmtCtx(n))));
    const tEnabled = mkToggle('Group enabled', g.enabled !== false);
    const poolToggle = mkToggle('All-connected pool (every connected account, dynamic catalog)',
      !g.members || !g.members.length);
    const membersEl = h('div', { class: 'routing-members' });
    let catalog = modelsCache;
    const syncMembers = () => { membersEl.hidden = poolToggle.input.checked; };
    poolToggle.input.addEventListener('change', syncMembers);
    const addMember = (member) => membersEl.append(memberRow(member || { provider: 'openrouter', priority: 0 }, catalog));
    (g.members || []).forEach(addMember);
    syncMembers();
    loadModels(false).then((c) => {
      catalog = c;
      // Rebuild rows so account/model lists fill in, keeping typed values.
      const current = [...membersEl.children].map((r) => r.read());
      membersEl.replaceChildren();
      current.forEach(addMember);
    }).catch(() => {});
    const save = h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: async () => {
      const name = nameIn.value.trim();
      const id = (isNew ? idIn.value.trim() || slugify(name) : g.id);
      if (!name) { toast('Give the group a name.', { type: 'error' }); return; }
      const requirements = { tools: tTools.input.checked, vision: tVision.input.checked,
        reasoning: tReason.input.checked };
      if (ctxSel.value) requirements.minContextTokens = Number(ctxSel.value);
      const payload = { id, name, builtin: !!g.builtin, algorithm: algoSel.value,
        members: poolToggle.input.checked ? [] : [...membersEl.children].map((r) => r.read()),
        requirements, enabled: tEnabled.input.checked };
      save.disabled = true;
      try {
        const out = await cmd(isNew ? 'create-group' : 'update-group', { group: payload });
        groupsCache = { groups: out.groups || [], algorithms: out.algorithms || [] };
        toast('Group “' + name + '” saved.', { type: 'success' });
        onSaved && onSaved();
        doc.querySelector('.dialog-overlay .dialog [data-close]')?.click();
      } catch (e) { errToast(e); save.disabled = false; }
    } }, isNew ? 'Create group' : 'Save group');
    const field = (label, control, hint) => h('div', { class: 'field' },
      h('label', { class: 'field-label' }, label), control,
      hint ? h('p', { class: 'field-hint' }, hint) : null);
    const body = h('div', { class: 'vault-screen routing-editor' },
      field('Name', nameIn), field('Id', idIn, isNew ? 'Lowercase letters, digits, - and _.' : 'Builtin/custom id cannot change.'),
      field('Algorithm', algoSel),
      h('div', { class: 'routing-toggles' }, tTools.el, tVision.el, tReason.el, tEnabled.el),
      field('Minimum context', ctxSel, 'Unknown context never satisfies a minimum.'),
      h('div', { class: 'routing-toggles' }, poolToggle.el),
      h('p', { class: 'field-hint' }, 'Members: provider + optional account + optional model. '
        + 'Blank model = that provider’s whole dynamic catalog. Lower priority wins under Priority / Fill first.'),
      membersEl,
      h('div', { class: 'row-actions' },
        h('button', { type: 'button', class: 'btn btn-default btn-sm',
          onclick: () => { poolToggle.input.checked = false; syncMembers(); addMember(); } }, 'Add member'),
        save));
    openDialog({ title: isNew ? 'New routing group' : 'Edit group — ' + g.name,
      description: 'The engine stores the group; chat sends group:' + (g.id || '<id>') + ' and it resolves per request.',
      body, size: 'lg', align: 'top' });
  }

  /* ---------- Providers-panel section ---------- */
  function panelSection() {
    const wrap = h('section', { class: 'routing-panel', 'aria-label': 'Auto-routing' });
    const listEl = h('ul', { class: 'vault-list routing-groups' });
    const statusEl = h('p', { class: 'field-hint', role: 'status' }, 'Loading routing groups…');
    const paint = (groups) => {
      const cur = parseProviderString(currentProvider());
      listEl.replaceChildren(...groups.map((g) => {
        const inUse = cur.kind === 'group' && cur.id === g.id;
        const btn = (label, fn) => h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: fn }, label);
        return h('li', { class: 'vault-row routing-group-row', 'data-group-id': g.id },
          h('div', { class: 'vault-row-text' },
            h('p', { class: 'vault-row-name' }, g.name, ' ',
              h('span', { class: 'chip routing-chip' }, g.builtin ? 'builtin' : 'custom'),
              g.enabled === false ? h('span', { class: 'chip routing-chip-warn' }, 'disabled') : null,
              inUse ? h('span', { class: 'chip' }, 'In use') : null),
            h('p', { class: 'vault-row-sub' }, groupSummary(g) + ' · group:' + g.id)),
          h('div', { class: 'vault-row-actions' },
            btn(inUse ? 'In use' : 'Use', () => { selectGroup(g); paint(groups); }),
            btn('Preview', () => openPreview(g)),
            btn('Edit', () => openEditor(g, () => refresh(true))),
            g.builtin
              ? btn('Reset', async () => {
                  if (!confirm('Reset “' + g.name + '” to its shipped defaults?')) return;
                  try { const out = await cmd('reset-group', { id: g.id });
                    groupsCache = { groups: out.groups || [], algorithms: out.algorithms || [] };
                    paint(groupsCache.groups); toast('Group reset.', { type: 'success' }); } catch (e) { errToast(e); }
                })
              : btn('Delete', async () => {
                  if (!confirm('Delete group “' + g.name + '”?')) return;
                  try { const out = await cmd('delete-group', { id: g.id });
                    groupsCache = { groups: out.groups || [], algorithms: out.algorithms || [] };
                    paint(groupsCache.groups); toast('Group deleted.', { type: 'success' }); } catch (e) { errToast(e); }
                }),
            btn(g.enabled === false ? 'Enable' : 'Disable', async () => {
              try { const out = await cmd('update-group', { group: { ...g, enabled: g.enabled === false } });
                groupsCache = { groups: out.groups || [], algorithms: out.algorithms || [] };
                paint(groupsCache.groups); } catch (e) { errToast(e); }
            })));
      }));
      statusEl.textContent = groups.length + ' groups · selecting one sends group:<id> for new chats; '
        + 'the engine picks a candidate per request and falls back on quota/auth errors.';
    };
    const refresh = async (force) => {
      try { paint((await loadGroups(force)).groups); }
      catch (e) {
        statusEl.textContent = 'Auto-routing unavailable in this build: ' + (e?.message || e);
        listEl.replaceChildren();
      }
    };
    wrap.append(
      h('div', { class: 'provider-group-label routing-panel-head' }, 'Auto-routing groups',
        h('span', { class: 'routing-panel-actions' },
          h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: () => refresh(true) }, 'Refresh'),
          h('button', { type: 'button', class: 'btn btn-default btn-sm',
            onclick: () => openEditor(null, () => refresh(true)) }, 'New group'))),
      h('p', { class: 'field-hint' }, 'A group is a routing policy over your connected accounts. '
        + 'Prices and capabilities come from each provider’s catalog; unknown stays labelled unknown.'),
      statusEl, listEl);
    refresh(false);
    return wrap;
  }

  /* ---------- model picker ---------- */
  function openPicker(trigger, fallback) {
    const settings = appRef.settings;
    if (!appRef.chat.ready) { fallback(trigger); return; }
    openPopover(trigger, (el, close) => {
      const list = h('div', { class: 'model-popover-list scroll-thin', role: 'listbox', 'aria-label': 'Models and routing groups' });
      const status = h('div', { class: 'menu-label', role: 'status', hidden: true });
      const filters = { query: '', tools: false, vision: false, reasoning: false,
        minContext: 0, format: '', provider: '' };
      let groups = groupsCache ? groupsCache.groups : null;
      let catalog = modelsCache;   // null = loading, [] = unavailable
      let catalogError = '';
      const searchInput = h('input', { type: 'search', class: 'input',
        placeholder: 'Search groups or models, or type a model ID',
        'aria-label': 'Search groups and models', autocomplete: 'off', spellcheck: false,
        oninput: () => { filters.query = searchInput.value.trim(); render(); },
        onkeydown: (e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.menu-item')?.focus(); }
          else if (e.key === 'Enter') { e.preventDefault(); list.querySelector('.menu-item')?.click(); }
        } });
      const chipBtn = (key, label) => {
        const b = h('button', { type: 'button', class: 'btn btn-default btn-sm routing-filter-chip',
          'aria-pressed': 'false', onclick: () => { filters[key] = !filters[key]; render(); } }, label);
        b.dataset.filterKey = key;
        return b;
      };
      const ctxSel = h('select', { class: 'input routing-filter-select', 'aria-label': 'Minimum context',
        onchange: () => { filters.minContext = Number(ctxSel.value) || 0; render(); } },
        h('option', { value: '' }, 'Any ctx'),
        ...[64000, 128000, 200000, 1000000].map((n) => h('option', { value: String(n) }, '≥' + fmtCtx(n))));
      const fmtSel = h('select', { class: 'input routing-filter-select', 'aria-label': 'Format',
        onchange: () => { filters.format = fmtSel.value; render(); } },
        h('option', { value: '' }, 'Any format'),
        ...['anthropic', 'openai', 'gemini', 'web', 'on-device'].map((f) => h('option', { value: f }, f)));
      const provSel = h('select', { class: 'input routing-filter-select', 'aria-label': 'Provider',
        onchange: () => { filters.provider = provSel.value; render(); } },
        h('option', { value: '' }, 'Any provider'));
      const filterRow = h('div', { class: 'routing-filter-row', role: 'group', 'aria-label': 'Model filters' },
        chipBtn('tools', 'Tools'), chipBtn('vision', 'Vision'), chipBtn('reasoning', 'Reasoning'),
        ctxSel, fmtSel, provSel);
      const groupHead = (label) => h('div', { class: 'menu-label', 'aria-hidden': 'true' },
        h('span', { class: 'truncate' }, label));
      const choose = (provider, model) => settings.set({ provider, model: model || '' });

      function dynamicRow(entry, m) {
        const accounts = (entry.accounts || []).filter((a) => a.enabled);
        const cur = parseProviderString(currentProvider());
        const pinnedHere = cur.kind === 'pin' && cur.provider === entry.provider && cur.model === m.id;
        const plainHere = currentProvider() === entry.provider && settings.get('model') === m.id;
        const sub = capChips(entry.provider, m).join(' · ') + ' · ' + priceLabel(m);
        const main = menuItem({ label: m.id, sub, checked: pinnedHere || plainHere, role: 'option',
          attrs: { 'data-provider': entry.provider, 'data-model': m.id },
          onSelect: () => choose(entry.provider, m.id) }, close);
        main.classList.add('routing-model-main');
        const pinBtn = h('button', { type: 'button', class: 'btn btn-default btn-sm routing-pin-btn',
          title: accounts.length > 1 ? 'Pin a specific account + this model'
            : 'Pin this exact account + model (no substitution)',
          onclick: (e) => {
            e.stopPropagation();
            if (accounts.length <= 1) {
              selectProviderString(pinString(entry.provider, accounts[0]?.id || null, m.id),
                'Pinned ' + providerLabel(entry.provider) + ' / ' + m.id);
              close(true);
              return;
            }
            // Expand account choices under the row.
            const holder = pinBtn.closest('.routing-model-row');
            let sub2 = holder.querySelector('.routing-account-rows');
            if (sub2) { sub2.remove(); return; }
            sub2 = h('div', { class: 'routing-account-rows' }, ...accounts.map((a) =>
              menuItem({ label: 'Pin ' + a.label, sub: pinString(entry.provider, a.id, m.id),
                role: 'option', checked: pinnedHere && cur.accountId === a.id,
                onSelect: () => selectProviderString(pinString(entry.provider, a.id, m.id),
                  'Pinned ' + a.label + ' / ' + m.id) }, close)));
            holder.append(sub2);
          } }, 'Pin');
        return h('div', { class: 'routing-model-row' },
          h('div', { class: 'routing-model-line' }, main, pinBtn));
      }

      function render() {
        for (const b of filterRow.querySelectorAll('[data-filter-key]')) {
          const on = !!filters[b.dataset.filterKey];
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', String(on));
        }
        const q = filters.query.toLowerCase();
        const children = [];
        let shown = 0; let hidden = 0; let exact = false;
        const cur = parseProviderString(currentProvider());
        // 1) Routing groups first.
        const gWrap = h('div', { role: 'group', 'aria-label': 'Routing groups' }, groupHead('Auto-routing groups'));
        if (groups === null) gWrap.append(h('div', { class: 'menu-label' }, 'Loading groups…'));
        else if (!groups.length) gWrap.append(h('div', { class: 'menu-label' }, 'No groups (engine unavailable)'));
        else for (const g of groups) {
          if (q && !(g.name + ' ' + g.id + ' ' + g.algorithm).toLowerCase().includes(q)) continue;
          gWrap.append(menuItem({ label: g.name + (g.enabled === false ? ' (disabled)' : ''),
            sub: groupSummary(g), checked: cur.kind === 'group' && cur.id === g.id,
            disabled: g.enabled === false, role: 'option',
            attrs: { 'data-group-id': g.id },
            onSelect: () => selectGroup(g) }, close));
        }
        if (gWrap.children.length > 1) children.push(gWrap);
        // 2) Free Router (unchanged behaviour).
        if (!q || 'free router'.includes(q)) {
          const auto = typeof agentProvider === 'function' ? agentProvider('auto') : { label: 'Free Router', sub: '' };
          children.push(h('div', { role: 'group', 'aria-label': 'Free Router' }, groupHead('Free'),
            menuItem({ label: 'Free Router (auto)', sub: auto.sub, checked: currentProvider() === 'auto',
              role: 'option', onSelect: () => choose('auto', '') }, close)));
        }
        // 3) Dynamic catalog per connected/anonymous provider.
        if (catalog === null) {
          children.push(h('div', { role: 'group', 'aria-label': 'Dynamic catalog' },
            groupHead('Dynamic catalog'), h('div', { class: 'menu-label' }, 'Loading model catalogs…')));
        } else if (catalog.length) {
          for (const entry of catalog) {
            const models = (entry.models || []).filter((m) => modelMatches(entry.provider, m, filters));
            if ((entry.models || []).some((m) => m.id.toLowerCase() === q)) exact = true;
            if (!models.length) continue;
            const wrap = h('div', { role: 'group', 'aria-label': providerLabel(entry.provider) },
              groupHead(providerLabel(entry.provider)
                + ((entry.accounts || []).length ? ' · ' + entry.accounts.length + ' account(s)' : '')
                + (entry.catalogError ? ' · catalog: ' + entry.catalogError : '')));
            for (const m of models) {
              if (shown >= 120) { hidden++; continue; }
              shown++;
              wrap.append(dynamicRow(entry, m));
            }
            children.push(wrap);
          }
        } else {
          // Catalog unavailable: fall back to the classic per-provider lists.
          const keyed = settings.orderedProviders().filter((p) => p.needsKey && settings.status(p.id) === 'connected');
          for (const provider of keyed) {
            const models = settings.modelsFor(provider.id)
              .filter((m) => !q || m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q));
            if (!models.length) continue;
            const wrap = h('div', { role: 'group', 'aria-label': provider.label }, groupHead(provider.label));
            for (const m of models.slice(0, 80)) {
              shown++;
              wrap.append(menuItem({ label: m.id,
                sub: [m.isFree ? 'Free' : '', m.toolCalling === false ? 'No tools' : ''].filter(Boolean).join(' · ') || undefined,
                checked: provider.id === currentProvider() && m.id === settings.get('model'), role: 'option',
                onSelect: () => choose(provider.id, m.id) }, close));
            }
            children.push(wrap);
          }
          if (catalogError) children.push(h('div', { class: 'menu-label' },
            'Dynamic catalog unavailable: ' + catalogError));
        }
        // Typed model id for a keyed provider (preserved from the old picker).
        const keyed = settings.orderedProviders().filter((p) => p.needsKey && settings.status(p.id) === 'connected');
        const target = settings.provider.needsKey && settings.status(settings.provider.id) === 'connected'
          ? settings.provider : keyed[0];
        if (q && !exact && target) {
          const typed = filters.query;
          const item = menuItem({ label: 'Use “' + typed + '” with ' + target.label, icon: 'plus',
            role: 'option', onSelect: () => choose(target.id, typed) }, close);
          item.classList.add('is-action');
          children.push(h('div', { role: 'group', 'aria-label': 'Custom model' }, item));
        }
        if (!keyed.length && !(catalog || []).length && !q)
          children.push(h('div', { role: 'group', 'aria-label': 'Add a provider' },
            menuItem({ label: 'Add an API key for another provider…', icon: 'key-round', role: 'option',
              onSelect: () => appRef.openSettings('providers') }, close)));
        const note = !children.length ? 'No groups or models match'
          : hidden ? hidden + ' more. Use the filters or keep typing.' : '';
        status.textContent = note;
        status.hidden = !note;
        list.replaceChildren(...children);
      }
      render();
      el.append(h('div', { class: 'model-popover-search' }, icon('search'), searchInput),
        filterRow, list, status,
        h('div', { class: 'model-popover-footer routing-picker-footer' },
          menuItem({ label: 'Routing groups & preview…', icon: 'settings', role: null,
            onSelect: () => window.__providerPanel?.open() }, close),
          menuItem({ label: 'Manage providers…', icon: 'settings', role: null,
            onSelect: () => appRef.openSettings('providers') }, close)));
      el.addEventListener('keydown', (e) => {
        if (e.target === searchInput) return;
        if (e.key === 'ArrowUp' && doc.activeElement === el.querySelector('.model-popover-list .menu-item')) {
          e.preventDefault(); searchInput.focus(); return;
        }
        if (typeof menuKeys === 'function') menuKeys(el, e);
      });
      const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      requestAnimationFrame(() => ((coarse ? null : searchInput)
        || list.querySelector('.menu-item[aria-selected="true"]') || el.querySelector('.menu-item'))
        ?.focus({ preventScroll: true }));
      loadGroups(false).then(() => { groups = groupsCache.groups; render(); })
        .catch(() => { groups = []; render(); });
      loadModels(false).then((c) => {
        catalog = c;
        const ids = [...new Set(c.map((p) => p.provider))];
        provSel.replaceChildren(h('option', { value: '' }, 'Any provider'),
          ...ids.map((id) => h('option', { value: id }, providerLabel(id))));
        render();
      }).catch((e) => { catalog = []; catalogError = e?.message || String(e); render(); });
    }, { class: 'model-popover routing-picker', side: 'top', align: 'start', label: 'Choose a group or model' });
  }

  function install(app) {
    appRef = app;
    if (app && typeof app.openModelPicker === 'function' && !app.__routingPicker) {
      const fallback = app.openModelPicker.bind(app);
      app.__routingPicker = true;
      app.openModelPicker = (trigger) => openPicker(trigger, fallback);
    }
    // Warm the group-name cache so the composer label can show the name.
    loadGroups(false).catch(() => {});
  }
  const api = { install, cmd, loadGroups, loadModels, panelSection, openPreview, openEditor,
    selectGroup, priceLabel, formatOf, capChips, modelMatches, candidateWhy, groupSummary,
    reqSummary, membersSummary, pinString, parseProviderString, slugify, algoLabel, ROUTABLE };
  if (typeof window !== 'undefined') window.__routing = api;
  return api;
})();
