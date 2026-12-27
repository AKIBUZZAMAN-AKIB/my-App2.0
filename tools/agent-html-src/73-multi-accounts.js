/* Multiple accounts per provider (OmniRoute-style connections).
   Each account has its own stable device identity in the engine, so
   accounts present as separate devices. This reduces account linking;
   it cannot guarantee a provider will not detect or ban an account.
   Inline everywhere (Settings detail, connect sheets): rotation chips,
   rename in place, enable/disable, delete with an inline confirm — no
   native select/prompt/confirm. Every mutation invalidates the routing
   catalog cache and announces `providers-changed`, so the model picker
   and Settings never paint a stale account list. */
const MultiAccounts = (() => {
  const parse = (r) => { try { return typeof r === 'string' ? JSON.parse(r) : r; } catch { return {}; } };
  const nextLabel = (count) => 'Account ' + (Number(count || 0) + 1);
  function announce(provider, action) {
    try { window.__routing?.invalidate?.(provider); } catch (e) {}
    try {
      doc.dispatchEvent(new CustomEvent('providers-changed', { detail: { provider, action } }));
    } catch (e) {}
    try { window.__app?.settings?.refreshFromNative?.(); } catch (e) {}
  }
  async function cmd(action, provider, extra) {
    const out = parse(await bridge.exchangeOAuthCode('https://accounts.local/action',
      JSON.stringify({ __account_action: { action, provider, ...(extra || {}) } }), 'application/json'));
    if (out && (out.success === false || out.error))
      throw new Error(out.error || out.message || 'Account action failed.');
    if (action !== 'list') announce(provider, action);
    return out;
  }
  async function nextAccountLabel(provider) {
    try {
      const out = await cmd('list', provider);
      return nextLabel((out.accounts || []).length);
    } catch (e) { return 'Account 1'; }
  }
  const STRATEGIES = [
    ['least-used', 'Least used', 'Round-robin: the account used least goes first'],
    ['fill-first', 'Fill first', 'The active account goes first until it fails'],
  ];
  function render(provider, onAdd) {
    const wrap = h('section', { class: 'multi-accounts', 'aria-label': 'Accounts' });
    const list = h('ul', { class: 'vault-list account-list' });
    const status = h('p', { class: 'field-hint account-status', role: 'status' }, 'Loading accounts…');
    let strategy = 'least-used';
    let accounts = null; // null = loading
    let loadError = '';
    let editingId = null;
    let confirmDeleteId = null;
    let busy = false;
    const stratRow = h('div', { class: 'account-strategy', role: 'group', 'aria-label': 'Account rotation strategy' });
    const paintStrategy = () => {
      stratRow.replaceChildren(...STRATEGIES.map(([id, label, hint]) =>
        h('button', { type: 'button', class: 'btn btn-default btn-sm choice-chip' + (strategy === id ? ' is-active' : ''),
          'aria-pressed': String(strategy === id), title: hint, disabled: busy || !accounts?.length,
          onclick: async () => {
            if (strategy === id || busy) return;
            busy = true; paintStrategy();
            try { const out = await cmd('set-strategy', provider, { strategy: id }); strategy = out.strategy || id; }
            catch (e) { status.textContent = 'Could not save rotation: ' + redactSecrets(e?.message || String(e), 160); }
            busy = false; renderState();
          } }, label)));
    };
    const act = async (fn) => {
      if (busy) return;
      busy = true; renderState();
      try { await fn(); editingId = null; confirmDeleteId = null; await load(); }
      catch (e) {
        status.textContent = redactSecrets(e?.message || String(e), 200);
        busy = false; renderState();
      }
    };
    function accountRow(a) {
      const cooling = a.cooldownUntil && a.cooldownUntil * 1000 > Date.now();
      const sub = [a.masked, a.deviceId ? 'device ' + a.deviceId : '', 'used ' + (a.useCount || 0) + '×',
        cooling ? 'cooling down' : ''].filter(Boolean).join(' · ');
      let nameEl;
      if (editingId === a.id) {
        const input = h('input', { class: 'input account-rename-input', type: 'text', value: a.label,
          maxlength: '80', 'aria-label': 'Account name', autocomplete: 'off' });
        const save = h('button', { type: 'button', class: 'btn btn-default btn-sm', disabled: busy,
          onclick: () => {
            const label = input.value.trim();
            if (!label) { status.textContent = 'Give the account a name.'; input.focus(); return; }
            act(() => cmd('rename', provider, { id: a.id, label }));
          } }, 'Save name');
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); save.click(); }
          if (e.key === 'Escape') { editingId = null; renderState(); }
        });
        const cancel = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: busy,
          onclick: () => { editingId = null; renderState(); } }, 'Cancel');
        requestAnimationFrame(() => { input.focus(); input.select(); });
        nameEl = h('div', { class: 'account-rename' }, input, save, cancel);
      } else {
        nameEl = h('p', { class: 'vault-row-name account-name' },
          h('span', { class: 'truncate' }, a.label),
          a.active ? h('span', { class: 'chip' }, 'Active') : null,
          a.enabled ? null : h('span', { class: 'chip chip-muted' }, 'Disabled'),
          cooling ? h('span', { class: 'chip chip-muted' }, 'Cooling down') : null);
      }
      const actions = confirmDeleteId === a.id
        ? h('div', { class: 'vault-row-actions account-actions' },
            h('span', { class: 'field-hint' }, 'Delete ' + a.label + '?'),
            h('button', { type: 'button', class: 'btn btn-destructive btn-sm', disabled: busy,
              onclick: () => act(() => cmd('delete', provider, { id: a.id })) }, 'Confirm delete'),
            h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: busy,
              onclick: () => { confirmDeleteId = null; renderState(); } }, 'Keep'))
        : h('div', { class: 'vault-row-actions account-actions' },
            a.active ? null : h('button', { type: 'button', class: 'btn btn-outline btn-sm', disabled: busy || !a.enabled,
              title: a.enabled ? 'Use this account first' : 'Enable this account first',
              onclick: () => act(() => cmd('set-active', provider, { id: a.id })) }, 'Make active'),
            h('button', { type: 'button', class: 'btn btn-default btn-sm', disabled: busy,
              onclick: () => { editingId = a.id; confirmDeleteId = null; renderState(); } }, 'Rename'),
            h('button', { type: 'button', class: 'btn btn-default btn-sm', disabled: busy,
              'aria-pressed': String(!!a.enabled),
              onclick: () => act(() => cmd(a.enabled ? 'disable' : 'enable', provider, { id: a.id })) },
              a.enabled ? 'Disable' : 'Enable'),
            h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: busy,
              onclick: () => { confirmDeleteId = a.id; editingId = null; renderState(); } }, 'Delete'));
      return h('li', { class: 'vault-row account-row' + (a.enabled ? '' : ' is-disabled'), 'data-account-id': a.id },
        h('div', { class: 'vault-row-text' }, nameEl, h('p', { class: 'vault-row-sub' }, sub)),
        actions);
    }
    function renderState() {
      paintStrategy();
      if (accounts === null) {
        status.textContent = 'Loading accounts…';
        list.replaceChildren(h('li', { class: 'vault-row account-empty', 'aria-hidden': 'true' },
          h('div', { class: 'vault-row-text' },
            h('p', { class: 'skeleton-line' }), h('p', { class: 'skeleton-line is-short' }))));
        return;
      }
      if (loadError) {
        status.textContent = '';
        list.replaceChildren(h('li', { class: 'vault-row account-empty' },
          h('div', { class: 'vault-row-text' },
            h('p', { class: 'vault-row-name' }, 'Accounts unavailable'),
            h('p', { class: 'vault-row-sub' }, loadError)),
          h('div', { class: 'vault-row-actions' },
            h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: () => load() }, 'Retry'))));
        return;
      }
      if (!accounts.length) {
        status.textContent = '';
        list.replaceChildren(h('li', { class: 'vault-row account-empty' },
          h('div', { class: 'vault-row-text' },
            h('p', { class: 'vault-row-name' }, 'No account yet'),
            h('p', { class: 'vault-row-sub' }, 'Connect the first account above. It will appear here.'))));
        return;
      }
      status.textContent = accounts.length + (accounts.length === 1 ? ' account' : ' accounts')
        + ' · rotation: ' + (STRATEGIES.find(([id]) => id === strategy) || [])[1];
      list.replaceChildren(...accounts.map(accountRow));
    }
    async function load() {
      try {
        const out = await cmd('list', provider);
        strategy = out.strategy || 'least-used';
        accounts = out.accounts || [];
        loadError = '';
      } catch (e) {
        accounts = [];
        loadError = 'The engine did not return accounts for this provider. '
          + redactSecrets(e?.message || String(e), 140);
      }
      busy = false;
      renderState();
      return accounts;
    }
    const addBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm account-add',
      onclick: () => onAdd && onAdd(nextLabel((accounts || []).length)) }, '+ Add account');
    wrap.append(
      h('div', { class: 'field-label-row' },
        h('p', { class: 'field-label' }, 'Accounts'), addBtn),
      h('p', { class: 'field-hint' },
        'Accounts rotate automatically; on an auth or quota error the next account is tried. '
        + 'Each account has its own stable device identity, which reduces linking but cannot guarantee no detection or ban.'),
      h('p', { class: 'field-label account-rotation-label' }, 'Rotation'),
      stratRow, status, list);
    renderState();
    load();
    wrap.refresh = load;
    wrap.accounts = () => accounts;
    return wrap;
  }
  function open(provider, name, onAdd) {
    const body = h('div', { class: 'vault-screen' }, render(provider, onAdd));
    openDialog({ title: name + ' accounts',
      description: 'Multiple accounts, automatic fallback, separate device identity per account.',
      body, size: 'lg', align: 'top' });
  }
  const api = { cmd, render, open, nextLabel, nextAccountLabel, announce };
  if (typeof window !== 'undefined') window.__multiAccounts = api;
  return api;
})();
