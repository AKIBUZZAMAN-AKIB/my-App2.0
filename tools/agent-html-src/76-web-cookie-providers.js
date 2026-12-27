/* Web-cookie providers: paste your own web session credential per provider.
   Stored only in the engine key store (auth type web_cookie), never shown
   back. Only providers with a real engine chat executor are listed.
   Warning shown before saving: using a web session outside the site may
   violate provider terms and can get the account flagged or banned.
   The account name field sits FIRST, before Open site, prefilled
   "Account N" and editable; the saved account uses exactly that label.
   Settings > Providers is the single home: open() redirects there, and
   renderForm() is the inline detail form (connect() is the same form in
   a sheet for picker/add-account entry points). */
const WebCookieProviders = (() => {
  const LIST = [{"id": "blackbox-web", "name": "Blackbox Web (Subscription)", "site": "https://app.blackbox.ai", "label": "session cookie", "how": "Copy __Secure-authjs.session-token value or the full Cookie header from app.blackbox.ai.", "ready": true, "note": "Chat ready: session cookie + validated-token executor."}, {"id": "claude-web", "name": "Claude Web", "site": "https://claude.ai", "label": "sessionKey cookie", "how": "DevTools > Application > Cookies > claude.ai: copy the sessionKey value.", "ready": true, "note": "Chat ready. Paste the full Cookie header if sessionKey alone gets 403. Paid accounts risk a ban (provider warning)."}, {"id": "deepseek-web", "name": "DeepSeek Web", "site": "https://chat.deepseek.com", "label": "userToken", "how": "chat.deepseek.com logged in > DevTools > Application > Local Storage > https://chat.deepseek.com > userToken. Full JSON or raw value both work.", "ready": true, "note": "Chat ready: native proof-of-work executor."}, {"id": "gemini-web", "name": "Gemini Web (Free)", "site": "https://gemini.google.com", "label": "cookie header / __Secure-1PSID", "how": "Paste full cookie header, __Secure-1PSID value, or JSON cookie export from gemini.google.com; include __Secure-1PSIDTS/__Secure-1PSIDCC when available.", "ready": true, "note": "Chat ready: full cookie jar executor. Paste ALL gemini.google.com cookies, not only __Secure-1PSID."}, {"id": "huggingchat", "name": "HuggingChat (Free)", "site": "https://huggingface.co/chat", "label": "full Cookie header", "how": "Paste full Cookie header from huggingface.co/chat including hf-chat.", "ready": true, "note": "Chat ready: conversation + JSONL stream executor."}, {"id": "kimi-web", "name": "Kimi Web", "site": "https://www.kimi.ai", "label": "access_token", "how": "Paste access_token from www.kimi.ai DevTools > Application > Local Storage; legacy kimi-auth cookie also accepted.", "ready": true, "note": "Chat ready: Connect-RPC executor with your kimi-auth JWT."}, {"id": "notion-web", "name": "Notion AI Web (Experimental)", "site": "https://www.notion.so", "label": "token_v2 value", "how": "Paste only token_v2 cookie VALUE from app.notion.com, not token_v2= or full header.", "ready": true, "note": "Chat ready: token_v2 transcript executor. May 403 if used from a different network than login."}, {"id": "perplexity-web", "name": "Perplexity Web (Pro/Max)", "site": "https://www.perplexity.ai", "label": "session cookie header", "how": "Paste Perplexity session cookie header (__Secure-pplx.session. and pplx.session-id) or legacy __Secure-next-auth.session-token.", "ready": true, "note": "Chat ready. Include cf_clearance in the cookie header; Cloudflare may still block."}, {"id": "t3-web", "name": "t3.chat (Pro/Free)", "site": "https://t3.chat", "label": "convex-session-id + Cookie", "how": "Copy convex-session-id from t3.chat Local Storage plus Cookie header from any request; paste both.", "ready": true, "note": "Chat ready: Cookie + convex-session-id executor. Paid t3.chat account required."}, {"id": "venice-web", "name": "Venice Web (Privacy)", "site": "https://venice.ai", "label": "__client cookie", "how": "Paste __client cookie value from .clerk.venice.ai (DevTools > Application > Cookies).", "ready": true, "note": "Chat ready: Clerk session + attestation executor. Cloudflare may block non-browser TLS."}];
  const parse = (r) => { try { return typeof r === 'string' ? JSON.parse(r) : r; } catch { return {}; } };
  let appRef = null;
  function announce(p, action) {
    if (typeof MultiAccounts !== 'undefined') MultiAccounts.announce(p.id, action);
  }
  function renderForm(p, opts) {
    opts = opts || {};
    const nameIn = h('input', { class: 'input provider-account-name', type: 'text',
      value: opts.label || (opts.add ? 'Account 1' : ''), maxlength: '80', autocomplete: 'off',
      'aria-label': 'Account name',
      placeholder: opts.add ? 'Account name' : 'Keep current account name' });
    let nameTouched = !!opts.label;
    nameIn.addEventListener('input', () => { nameTouched = true; });
    // Prefill the real next number once the engine answers, unless typed.
    if (!opts.label && typeof MultiAccounts !== 'undefined') {
      MultiAccounts.cmd('list', p.id).then((out) => {
        const count = (out.accounts || []).length;
        if (!nameTouched && nameIn.isConnected && (opts.add || count === 0))
          nameIn.value = MultiAccounts.nextLabel(count);
      }).catch(() => {});
    }
    const cred = h('textarea', { class: 'input provider-credential', rows: '4', placeholder: p.label,
      'aria-label': p.label, autocomplete: 'off', spellcheck: 'false' });
    const err = h('p', { class: 'field-hint provider-form-error', role: 'alert' });
    const status = h('p', { class: 'field-hint provider-form-status', role: 'status' }, 'Checking saved credential…');
    let busy = false;
    const buttons = [];
    const setBusy = (v) => { busy = v; for (const b of buttons) b.disabled = v; };
    async function refreshStatus() {
      try {
        const s = parse(await bridge.getAuthStatus(p.id));
        status.textContent = s.hasKey || s.has_key
          ? 'Saved credential: ' + (s.masked || '***') + ' · paste a new one to replace it.'
          : 'No credential saved yet.';
        return !!(s.hasKey || s.has_key);
      } catch (e) {
        status.textContent = 'Could not check the saved credential in this build.';
        return false;
      }
    }
    const labelOf = () => nameIn.value.trim();
    async function renameActive(label) {
      // Primary save replaces the active account's credential; apply the
      // typed name to that same account so the label is never lost.
      try {
        const out = await MultiAccounts.cmd('list', p.id);
        const accounts = out.accounts || [];
        const active = accounts.find((a) => a.active) || accounts[0];
        if (active && active.label !== label)
          await MultiAccounts.cmd('rename', p.id, { id: active.id, label });
      } catch (e) { /* credential is saved; renaming is best-effort */ }
    }
    const openSite = h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: async () => {
      err.textContent = '';
      status.textContent = 'Opening ' + p.site + ' — sign in there, copy the credential, then come back and paste it below.';
      try {
        const kit = window.NativeKit || window.nativeKit?.();
        if (kit?.browser?.openExternal) await kit.browser.openExternal(p.site);
        else if (window.Capacitor?.Plugins?.NativeKitCustom?.openUrl)
          await window.Capacitor.Plugins.NativeKitCustom.openUrl({ url: p.site });
        else window.open(p.site, '_blank', 'noopener');
      } catch (e) {
        err.textContent = 'Could not open the site: ' + redactSecrets(e?.message || String(e), 160);
      }
    } }, 'Open site');
    const save = h('button', { type: 'button', class: 'btn btn-default btn-sm', onclick: async () => {
      const v = cred.value.trim();
      if (!v) { err.textContent = 'Paste the credential first.'; cred.focus(); return; }
      if (busy) return;
      setBusy(true); err.textContent = ''; status.textContent = 'Saving credential…';
      try {
        await bridge.setAuthKey(v, p.id, 'web_cookie');
        cred.value = '';
        if (labelOf()) await renameActive(labelOf());
        status.textContent = '✓ ' + p.name + ' connected'
          + (labelOf() ? ' as “' + labelOf() + '”' : '') + '. Credential stays in the engine key store.';
        announce(p, 'connect');
        await refreshStatus();
        opts.onSaved && opts.onSaved('connect');
      } catch (e) {
        err.textContent = redactSecrets(e?.message || String(e), 200);
        status.textContent = '';
      } finally { setBusy(false); }
    } }, opts.add ? 'Save as this account' : 'Save credential');
    const saveNew = h('button', { type: 'button', class: 'btn ' + (opts.add ? 'btn-default' : 'btn-outline') + ' btn-sm',
      onclick: async () => {
        const v = cred.value.trim();
        if (!v) { err.textContent = 'Paste the credential first.'; cred.focus(); return; }
        if (!labelOf()) { err.textContent = 'Name the new account first (top field).'; nameIn.focus(); return; }
        if (busy) return;
        setBusy(true); err.textContent = ''; status.textContent = 'Adding account…';
        try {
          await MultiAccounts.cmd('add', p.id, { authType: 'web_cookie', key: v, label: labelOf() });
          cred.value = '';
          status.textContent = '✓ ' + p.name + ' account “' + labelOf() + '” added with its own device identity.';
          await refreshStatus();
          // Next add gets the next free name, not this one again.
          nameTouched = false;
          try {
            const out = await MultiAccounts.cmd('list', p.id);
            if (!nameTouched && nameIn.isConnected)
              nameIn.value = MultiAccounts.nextLabel((out.accounts || []).length);
          } catch (e) {}
          opts.onSaved && opts.onSaved('add');
        } catch (e) {
          err.textContent = redactSecrets(e?.message || String(e), 200);
          status.textContent = '';
        } finally { setBusy(false); }
      } }, 'Save as new account');
    const remove = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: async () => {
      if (busy) return;
      setBusy(true);
      try {
        await bridge.deleteAuth(p.id);
        status.textContent = p.name + ' credential removed.';
        err.textContent = '';
        announce(p, 'disconnect');
        await refreshStatus();
        opts.onSaved && opts.onSaved('disconnect');
      } catch (e) { err.textContent = redactSecrets(e?.message || String(e), 200); }
      finally { setBusy(false); }
    } }, 'Remove');
    buttons.push(openSite, save, saveNew, remove);
    if (opts.add) {
      // Add-account must never overwrite the active account: the primary
      // Save (which replaces the active credential) and Remove are hidden,
      // leaving "Save as new account" as the only save path.
      save.hidden = true;
      remove.hidden = true;
    }
    const el = h('div', { class: 'vault-form provider-connect-form', 'data-provider-id': p.id },
      h('label', { class: 'field-label' }, 'Account name', nameIn),
      h('p', { class: 'field-hint' }, opts.add || opts.label
        ? 'Name this account first. The saved account uses this name; you can rename it later under Accounts.'
        : 'Leave empty to keep the current account name. For a new account, type its name here first.'),
      h('p', { class: 'field-hint' }, p.how),
      h('p', { class: 'settings-note', 'data-type': 'info' },
        'Warning: using your web session outside the site may violate the provider terms and can get your account flagged or banned. '
        + 'The credential is short-lived; re-paste when it expires. Never share it with anyone.'),
      h('p', { class: 'field-hint' }, p.note || 'Chat route implemented in this app.'),
      h('label', { class: 'field-label' }, p.label, cred),
      status, err,
      h('div', { class: 'row-actions provider-form-actions' }, openSite, remove, saveNew, save));
    el.focusCredential = () => { cred.focus(); cred.scrollIntoView({ block: 'center' }); };
    el.focusName = () => { nameIn.focus(); nameIn.select(); };
    el.setAddLabel = (label) => { if (label) { nameIn.value = label; nameTouched = true; } };
    el.refreshStatus = refreshStatus;
    refreshStatus();
    return el;
  }
  function connect(p, opts) {
    opts = opts || {};
    let dialog = null;
    const form = renderForm(p, { ...opts, onSaved: (action) => {
      accountsEl.refresh && accountsEl.refresh();
      opts.onSaved && opts.onSaved(action);
      // Return to where the user was (Settings detail / picker) by itself.
      // Removing a credential keeps the sheet open so the result is visible.
      if (action !== 'disconnect')
        setTimeout(() => dialog && dialog.close(), 900);
    } });
    const accountsEl = MultiAccounts.render(p.id, (label) => {
      form.setAddLabel(label);
      form.focusName();
    });
    const body = h('div', { class: 'vault-screen' }, form,
      h('div', { class: 'divider' }), accountsEl);
    dialog = openDialog({ title: (opts.add ? 'Add account — ' : 'Connect ') + p.name,
      description: 'Name the account, open the site, paste your own web session credential.',
      size: 'lg', body, align: 'top' });
    if (opts.add) requestAnimationFrame(() => form.focusName());
    return dialog;
  }
  function open() {
    // Single home: Settings > Providers (brand-grouped, all methods).
    if (appRef?.openSettings) { appRef.openSettings('providers'); return; }
    const body = h('div', { class: 'vault-screen' },
      h('p', { class: 'field-hint' }, 'Web Cookie providers live in Settings > Providers, grouped by brand with every other method.'));
    openDialog({ title: 'Web Cookie providers', description: 'Connect with a web session cookie/token instead of an API key.', body, size: 'lg', align: 'top' });
  }
  function install(app) {
    appRef = app;
    for (const footer of doc.querySelectorAll('.sidebar-footer')) {
      if (footer.querySelector('.web-cookie-open')) continue;
      const btn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm web-cookie-open',
        onclick: () => { app.setMobileSidebar?.(false); open(); } }, 'Web Cookie');
      footer.appendChild(btn);
    }
  }
  const api = { install, open, LIST, connect, renderForm };
  if (typeof window !== 'undefined') window.__webCookieProviders = api;
  return api;
})();
