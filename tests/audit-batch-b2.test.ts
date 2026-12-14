import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// Batch B2 (UI/security P2): B2 deep link, B4 biometric option, B5 always
// allow ordering, F5 widget sandbox, F6 PDF.js integrity, F9 init paths,
// F1b auth-store tightening. Behavioural where a harness can reach the code,
// static contract where the code is native (Kotlin/Swift/Java cannot run here).

const root = path.resolve(__dirname, '..');
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');

// ---------------------------------------------------------------- B2: ?ask=
describe('B2 deep link ?ask= never auto-sends', () => {
  function runAskScript(search: string) {
    const html = read('www/agent.html');
    const start = html.indexOf('/* "Ask AI"');
    expect(start).toBeGreaterThan(-1);
    const end = html.indexOf('</script>', start);
    const code = html.slice(start, end);

    class FakeTextArea {}
    Object.defineProperty(FakeTextArea.prototype, 'value', {
      set(v: string) { (this as any)._value = v; },
      get() { return (this as any)._value; },
    });
    const input: any = new FakeTextArea();
    let sendClicked = false;
    const send = { disabled: false, click() { sendClicked = true; } };
    input.dispatchEvent = () => true;
    input.focus = () => {};
    input.closest = () => ({ querySelector: () => send });
    const timers: Array<() => void> = [];
    const sandbox: any = {
      console,
      URLSearchParams,
      Event: class { constructor(public type: string, public opts: any) {} },
      HTMLTextAreaElement: FakeTextArea,
      location: { search, pathname: '/agent.html' },
      history: { replaceState: () => {} },
      document: { querySelector: () => input },
      window: { __app: {} },
      setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
    };
    vm.runInNewContext(code, sandbox);
    // Fire every scheduled callback: the old code clicked send after 300 ms.
    for (let i = 0; i < 10 && timers.length; i++) timers.splice(0).forEach((fn) => fn());
    return { value: input._value, sendClicked: () => sendClicked };
  }

  it('prefills the composer but leaves sending to the user', () => {
    const r = runAskScript('?ask=hello%20world');
    expect(r.value).toBe('hello world');
    expect(r.sendClicked()).toBe(false);
  });

  it('the shipped page contains no send-click in the ask handler', () => {
    const html = read('www/agent.html');
    const start = html.indexOf('/* "Ask AI"');
    const code = html.slice(start, html.indexOf('</script>', start));
    expect(code).not.toContain('.click()');
    expect(code).not.toContain('aui-composer-send');
  });
});

// ------------------------------------------------------------- B2: ?shell=
describe('B2 ?shell=off is session-only and recoverable', () => {
  function runIndexBoot(search: string, preset: { local?: Record<string, string>; session?: Record<string, string> } = {}) {
    const html = read('www/index.html');
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(m).toBeTruthy();
    const store = (init: Record<string, string> = {}) => {
      const map = new Map(Object.entries(init));
      return {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => { map.set(k, v); },
        removeItem: (k: string) => { map.delete(k); },
        dump: () => Object.fromEntries(map),
      };
    };
    const local = store(preset.local);
    const session = store(preset.session);
    const redirects: string[] = [];
    const sandbox: any = {
      window: { localStorage: local, sessionStorage: session },
      document: { documentElement: { style: { setProperty: () => {} } } },
      location: { search, replace: (u: string) => redirects.push(u) },
    };
    vm.runInNewContext(m![1], sandbox);
    return { local: local.dump(), session: session.dump(), redirects };
  }

  it('?shell=off writes sessionStorage only, never localStorage', () => {
    const r = runIndexBoot('?shell=off');
    expect(r.session['mn:shell']).toBe('off');
    expect(r.local['mn:shell']).toBeUndefined();
    expect(r.redirects).toEqual(['./home.html']);
  });

  it('a legacy persistent off flag no longer traps the user in separate pages', () => {
    const r = runIndexBoot('', { local: { 'mn:shell': 'off' } });
    expect(r.redirects).toEqual([]);
    expect(r.local['mn:shell']).toBeUndefined();
  });

  it('?shell=on clears the session flag and stays in the shell', () => {
    const r = runIndexBoot('?shell=on', { session: { 'mn:shell': 'off' }, local: { 'mn:shell': 'off' } });
    expect(r.session['mn:shell']).toBeUndefined();
    expect(r.local['mn:shell']).toBeUndefined();
    expect(r.redirects).toEqual([]);
  });

  it('theme-boot.js follows the same session-only rule', () => {
    const src = read('www/shell/theme-boot.js');
    expect(src).not.toContain("localStorage.setItem('mn:shell'");
    expect(src).toContain("sessionStorage");
    expect(src).not.toMatch(/const shellOff = window\.localStorage\.getItem\('mn:shell'\)/);
  });

  it('external deep links cannot flip the shell mode through the host', () => {
    const host = read('www/shell/host.js');
    const start = host.indexOf('onUrlOpen');
    const handler = host.slice(start, start + 800);
    expect(handler).toMatch(/delete\(['"]shell['"]\)|shell=/);
    expect(handler).not.toContain("open('./' + page + q)");
  });
});

// ------------------------------------------------- B4: biometric option
describe('B4 biometric option hidden only where it cannot work', () => {
  it('permissions page filters choices by biometric availability', () => {
    const src = read('tools/agent-html-src/40-permissions.js');
    const sandbox: any = { console, window: {} };
    const api = vm.runInNewContext(`${src}\nToolPermissions`, sandbox);
    expect(typeof api.visibleChoices).toBe('function');
    expect(api.visibleChoices(false).map((c: any) => c.value)).not.toContain('always_ask_biometric');
    expect(api.visibleChoices(true).map((c: any) => c.value)).toContain('always_ask_biometric');
    // The render path must actually consult availability, not just export a helper.
    expect(src).toContain('__biometricOption');
    expect(src).toMatch(/visibleChoices\(/);
  });

  it('Enter on a hidden saved fingerprint policy saves always_ask, never always_allow', async () => {
    // Regression: with biometrics unavailable the fingerprint choice is not
    // in the list, so findIndex(cur) was -1 and Math.max(0, -1) made
    // "Always allow" (index 0) the active option — one Enter silently
    // downgraded Ask+fingerprint to Always allow.
    const src = read('tools/agent-html-src/40-permissions.js');
    type El = any;
    const mkEl = (tag: string): El => {
      const el: El = {
        tagName: tag.toUpperCase(), children: [] as El[], parent: null, dataset: {}, style: {},
        attrs: {} as Record<string, string>, listeners: {} as Record<string, Array<(e: any) => void>>,
        className: '', _text: '', disabled: false, value: '', checked: false,
        setAttribute(k: string, v: string) { el.attrs[k] = String(v); if (k === 'id') el.id = String(v); },
        getAttribute(k: string) { return el.attrs[k] ?? null; },
        addEventListener(t: string, fn: (e: any) => void) { (el.listeners[t] ||= []).push(fn); },
        fire(t: string, e: any = {}) { for (const fn of el.listeners[t] || []) fn({ preventDefault() {}, stopPropagation() {}, target: el, ...e }); },
        append(...kids: any[]) {
          for (const k of kids.flat(9)) {
            if (k == null || k === false) continue;
            const node = typeof k === 'object' ? k : { tagName: '#text', children: [], _text: String(k), textContent: String(k) };
            node.parent = el; el.children.push(node);
          }
          return el;
        },
        replaceChildren() { el.children = []; },
        remove() { if (el.parent) el.parent.children = el.parent.children.filter((c: El) => c !== el); el.parent = null; },
        after(node: El) {
          const p = el.parent; node.parent = p;
          p.children.splice(p.children.indexOf(el) + 1, 0, node);
        },
        contains(node: El): boolean { return node === el || el.children.some((c: El) => c.contains?.(node)); },
        focus() {},
        getBoundingClientRect: () => ({ bottom: 100, top: 60 }),
        querySelector: () => null,
      };
      el.classList = {
        toggle(cls: string, on?: boolean) {
          const set = new Set(el.className.split(' ').filter(Boolean));
          if (on === undefined ? !set.has(cls) : on) set.add(cls); else set.delete(cls);
          el.className = [...set].join(' ');
        },
        add(cls: string) { el.classList.toggle(cls, true); },
        contains: (cls: string) => el.className.split(' ').includes(cls),
      };
      Object.defineProperty(el, 'textContent', {
        get() { return el._text + el.children.map((c: El) => c.textContent || '').join(''); },
        set(v: string) { el._text = String(v); el.children = []; },
      });
      return el;
    };
    const h = (tag: string, props: any, ...kids: any[]) => {
      const el = mkEl(tag);
      for (const [k, v] of Object.entries(props || {})) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = String(v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as any);
        else if (['value', 'checked', 'selected', 'disabled', 'hidden'].includes(k)) el[k] = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
      return el.append(...kids);
    };
    const saved: Array<[string, string, boolean]> = [];
    let uidN = 0;
    const sandbox: any = {
      console, setTimeout, clearTimeout, innerHeight: 800,
      window: { __biometricOption: { detect: async () => false } },
      document: { addEventListener() {}, removeEventListener() {} },
      h, icon: () => mkEl('span'), uid: () => `u${++uidN}`,
      engine: { has: () => false },
      nativeKit: () => ({ agent: {} }),
      toast: () => {}, confirmDialog: () => {},
      setChildren: (el: El, ...kids: any[]) => { el.replaceChildren(); return el.append(...kids); },
      appendKids: (el: El, ...kids: any[]) => el.append(...kids),
      bridge: {
        listToolPermissions: async () => [{ toolName: 'read_file', permission: 'always_ask_biometric', enabled: true }],
        setToolPermission: async (name: string, permission: string, enabled: boolean) => { saved.push([name, permission, enabled]); },
      },
    };
    const api = vm.runInNewContext(`${src}\nToolPermissions`, sandbox);
    const page: El = await api.render(null, () => {});
    const walk = (el: El, out: El[] = []): El[] => { out.push(el); for (const c of el.children || []) walk(c, out); return out; };
    const trigger = walk(page).find((el) => el.tagName === 'BUTTON' && el.dataset?.value === 'always_ask_biometric');
    expect(trigger, 'dropdown trigger for the saved fingerprint policy').toBeTruthy();
    trigger.fire('click');
    const list = walk(page).find((el) => el.getAttribute?.('role') === 'listbox');
    expect(list, 'open listbox').toBeTruthy();
    // The fingerprint option is hidden; the active option must be the safe
    // fallback the trigger already displays: Always ask.
    const active = list.children.find((li: El) => li.classList.contains('is-active'));
    expect(active?.getAttribute('data-value')).toBe('always_ask');
    list.fire('keydown', { key: 'Enter' });
    await new Promise((r) => setTimeout(r, 0));
    expect(saved).toEqual([['read_file', 'always_ask', true]]);
  });

  it('the sweep hides the option items but never the dropdown trigger button', async () => {
    const src = read('tools/agent-html-src/66-biometric-honest.js');
    // The old selector was single-quoted, so ${VALUE} never interpolated.
    expect(src).not.toContain("'option[value=\"${VALUE}\"");
    expect(src).toContain('.pd-option[data-value=');

    type El = any;
    const mk = (tagName: string, attrs: Record<string, string>, text: string): El => ({
      tagName, textContent: text, dataset: {}, style: {}, selected: false, parentElement: null, value: attrs.value,
      getAttribute: (k: string) => attrs[k] ?? null,
      setAttribute: (k: string, v: string) => { attrs[k] = v; },
      _attrs: attrs,
    });
    const option = mk('OPTION', { value: 'always_ask_biometric' }, 'Ask + fingerprint');
    option.selected = true;
    const fallback = mk('OPTION', { value: 'always_ask' }, 'Always ask');
    option.parentElement = { querySelectorAll: () => [option, fallback] };
    const pdOption = mk('LI', { 'data-value': 'always_ask_biometric' }, 'Ask + fingerprint');
    pdOption.className = 'pd-option';
    const trigger = mk('BUTTON', {}, 'Ask + fingerprint');
    const all = [option, fallback, pdOption, trigger];

    // Emulate selector matching faithfully enough: a literal ${VALUE} in the
    // selector matches nothing, exactly as in a real DOM.
    const matches = (el: El, part: string) => {
      part = part.trim();
      if (part === 'button') return el.tagName === 'BUTTON';
      const m = part.match(/^(?:\.([\w-]+))?(?:([a-z]+))?\[([\w-]+)="([^"]*)"\]$/i);
      if (!m) return false;
      const [, cls, tag, attr, val] = m;
      if (cls && !(el.className || '').split(' ').includes(cls)) return false;
      if (tag && el.tagName !== tag.toUpperCase()) return false;
      return el.getAttribute(attr) === val;
    };
    const documentFake: any = {
      readyState: 'complete',
      body: {},
      addEventListener: () => {},
      querySelectorAll: (sel: string) => all.filter((el) => sel.split(',').some((p) => matches(el, p))),
    };
    const windowFake: any = {
      NativeKitPro: { biometricState: () => 'none' },
      document: documentFake,
    };
    const sandbox: any = { console, window: windowFake, document: documentFake, setTimeout };
    vm.runInNewContext(src, sandbox);
    await windowFake.__biometricOption.apply();
    expect(option.style.display).toBe('none');
    expect(pdOption.style.display).toBe('none');
    expect(fallback.selected).toBe(true);
    // The trigger button showing the current choice must stay reachable.
    expect(trigger.style.display).not.toBe('none');
    expect(trigger.dataset.hiddenBiometric).toBeUndefined();
  });
});

// ------------------------------------------------- B5: always allow order
describe('B5 "Always allow" is saved only after a delivered approval', () => {
  function harness(opts: { scope?: string; chatAllow?: boolean; respond?: () => Promise<any>; saveFails?: boolean } = {}) {
    const order: string[] = [];
    const toasts: string[] = [];
    const src = read('tools/agent-html-src/12-approvals.js');
    const sandbox: any = {
      console,
      window: {},
      parseMaybeJSON: (v: any, dflt: any) => {
        if (v == null) return dflt;
        if (typeof v === 'object') return v;
        try { return JSON.parse(v); } catch { return dflt; }
      },
      toast: (msg: string) => toasts.push(msg),
      eventLog: { add: () => {} },
      DENIED_REASON: 'denied',
      biometricCheck: async () => ({ ok: true }),
      engine: { has: (f: string) => (f === 'subagentChatAllow' ? opts.chatAllow !== false : false) },
      Subagents: { settings: { alwaysAllowScope: opts.scope || 'chat' } },
      nativeKit: () => ({
        agent: {
          subagents: async () => { order.push('allowTool'); if (opts.saveFails) throw new Error('save failed'); return {}; },
        },
      }),
      bridge: {
        respondToApproval: async () => { order.push('respond'); return opts.respond ? opts.respond() : { delivered: true }; },
        respondToApprovalWithArgs: async () => ({ delivered: true }),
        setToolPermission: async () => { order.push('setToolPermission'); if (opts.saveFails) throw new Error('save failed'); },
      },
      h: () => ({}),
      renderApprovalCard: () => ({}),
      setChildren: () => {},
      icon: () => ({}),
    };
    const api = vm.runInNewContext(`${src}\nPendingApprovals`, sandbox);
    api.add({ toolCallId: 'a1', toolName: 'web_fetch', args: {}, sessionKey: '' });
    api.add({ toolCallId: 'a2', toolName: 'web_fetch', args: {}, sessionKey: '' });
    return { api, order, toasts };
  }

  it('delivered=false saves nothing and does not auto-approve other requests', async () => {
    const { api, order } = harness({ respond: async () => ({ delivered: false }) });
    await api.answer('a1', { approved: true, optionId: 'allow-always' });
    expect(order).toEqual(['respond']);
    expect(api.has('a2')).toBe(true);
  });

  it('a thrown respond saves nothing and keeps the request waiting', async () => {
    const { api, order } = harness({ respond: async () => { throw new Error('bridge down'); } });
    const ok = await api.answer('a1', { approved: true, optionId: 'allow-always' });
    expect(ok).toBe(false);
    expect(order).toEqual(['respond']);
    expect(api.has('a1')).toBe(true);
  });

  it('chat scope saves after respond, then covers other pending requests', async () => {
    const { api, order } = harness();
    await api.answer('a1', { approved: true, optionId: 'allow-always' });
    expect(order.slice(0, 2)).toEqual(['respond', 'allowTool']);
    await new Promise((r) => setTimeout(r, 0));
    // a2 was auto-approved through its own respond.
    expect(order.filter((x) => x === 'respond')).toHaveLength(2);
    expect(api.has('a2')).toBe(false);
  });

  it('chat scope never silently widens to global when the engine lacks chat allow', async () => {
    const { api, order, toasts } = harness({ chatAllow: false });
    await api.answer('a1', { approved: true, optionId: 'allow-always' });
    expect(order).toEqual(['respond']);
    expect(toasts.join(' ')).toMatch(/only this once|this time only/i);
    expect(api.has('a2')).toBe(true);
  });

  it('global scope saves after respond; delivered=false saves nothing', async () => {
    const okCase = harness({ scope: 'global' });
    await okCase.api.answer('a1', { approved: true, optionId: 'allow-always' });
    expect(okCase.order.slice(0, 2)).toEqual(['respond', 'setToolPermission']);

    const dead = harness({ scope: 'global', respond: async () => ({ delivered: false }) });
    await dead.api.answer('a1', { approved: true, optionId: 'allow-always' });
    expect(dead.order).toEqual(['respond']);
  });

  it('a failed permission save is reported and does not auto-approve others', async () => {
    const { api, order, toasts } = harness({ saveFails: true });
    await api.answer('a1', { approved: true, optionId: 'allow-always' });
    expect(order).toEqual(['respond', 'allowTool']);
    expect(api.has('a2')).toBe(true);
    expect(toasts.join(' ')).toMatch(/could not be saved|not saved/i);
  });

  it('the main chat card follows the same order (no save before respond, no default global)', () => {
    const html = read('www/agent.html');
    const start = html.indexOf('async respondToToolApproval');
    expect(start).toBeGreaterThan(-1);
    const seg = html.slice(start, start + 4000);
    const respondAt = seg.indexOf('await bridge.respondToApproval(part.approval.id');
    const saveAt = seg.indexOf('PendingApprovals.allowAlways');
    expect(respondAt).toBeGreaterThan(-1);
    expect(saveAt).toBeGreaterThan(respondAt);
    expect(seg).not.toContain("let scope = 'global'");
    expect(seg).toContain('delivered === false');
  });
});

// ------------------------------------------------------- F5: widget sandbox
describe('F5 agent HTML widgets are sandboxed by default', () => {
  it('native renderers default inline HTML to sandboxed', () => {
    const renderer = read('plugins/widget/android/src/main/java/dev/nativekit/widget/HtmlWidgetRenderer.java');
    const floating = read('plugins/widget/android/src/main/java/dev/nativekit/widget/FloatingWidgetService.java');
    expect(renderer).not.toContain('optBoolean("sandboxed", false)');
    expect(floating).not.toContain('optBoolean("sandboxed", false)');
    // Default follows the content: inline HTML (agent-authored) is sandboxed;
    // the bundled trusted page keeps its legacy access unless told otherwise.
    expect(renderer).toMatch(/optBoolean\("sandboxed",\s*inlineHtml/);
    expect(floating).toMatch(/optBoolean\("sandboxed",\s*html/);
  });
});

// --------------------------------------------------------- F6: PDF.js SRI
describe('F6 PDF.js loads only after integrity verification', () => {
  const shelf = () => read('www/openshelf.html');

  it('pins sha384 hashes for the module and the worker', () => {
    const src = shelf();
    // Computed from the pinned jsdelivr files for pdfjs-dist@6.2.108; the
    // three pre-existing SRI hashes in the same table were re-verified
    // against the CDN in the same pass and matched exactly.
    expect(src).toContain('"https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/build/pdf.mjs": "sha384-ZBNQD/ZuHE95jQ9E1MY43iSjj5XjXC1IbhFeSvpE1lRdZhfz2NpO96QHyZ44LQL2"');
    expect(src).toContain('"https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/build/pdf.worker.mjs": "sha384-V9kqOvnyXqXtJnsx/KWwiP7o5dsk2/AokGBg/aL+7ikVK7I6qk08aRlyIky5kaQT"');
  });

  it('never imports or workers the CDN URL directly', () => {
    const src = shelf();
    expect(src).not.toContain('import(PDFJS_MODULE_URL)');
    expect(src).not.toContain('workerSrc = PDFJS_WORKER_URL');
    expect(src).toContain('crypto.subtle.digest');
    expect(src).toMatch(/integrity/i);
  });

  it('CSP no longer allows the pdfjs CDN directory as a script source', () => {
    const cfg = JSON.parse(read('app.config.json'));
    const csp: string = cfg.security?.contentSecurityPolicy || JSON.stringify(cfg);
    const scriptSrc = csp.split(';').find((d) => d.trim().startsWith('script-src')) || '';
    expect(scriptSrc).not.toContain('pdfjs-dist');
    // The verified module is imported from a blob: URL the page built itself.
    expect(scriptSrc).toContain('blob:');
  });
});

// ---------------------------------------------------- F9: initialize paths
describe('F9 initialize/initWorkspace paths are contained natively', () => {
  const kotlin = () => read('plugins/native-agent/android/src/main/java/com/t6x/plugins/nativeagent/NativeAgentPlugin.kt');
  const swift = () => read('plugins/native-agent/ios/Sources/NativeAgentPlugin/NativeAgentPlugin.swift');

  it('Android rejects non-files:// and escaping paths, canonicalised under agent/', () => {
    const src = kotlin();
    expect(src).toContain('canonicalFile');
    expect(src).toMatch(/files:\/\//);
    expect(src).not.toMatch(/else \{\s*\n\s*path\s*\n\s*\}/);
    expect(src).toMatch(/agent/);
  });

  it('iOS rejects non-files:// and escaping paths, standardised under agent/', () => {
    const src = swift();
    expect(src).toMatch(/standardizedFileURL|standardizingPath/);
    expect(src).not.toMatch(/^\s*return path\s*$/m);
  });

  it('re-initialize with different paths is refused on both platforms', () => {
    expect(kotlin()).toMatch(/already initialized/i);
    expect(swift()).toMatch(/already initialized/i);
  });

  it('initWorkspace records initializedPaths on success, so a later call cannot relocate', () => {
    // Regression: initWorkspace checked initializedPaths but never set it,
    // so initWorkspace(A) followed by initWorkspace(B)/initialize(B) moved
    // the engine files despite the guard. The assignment must sit after the
    // native call succeeds and before resolve — a failed init records nothing.
    const kt = kotlin();
    const ktInit = kt.slice(kt.indexOf('fun initWorkspace'), kt.indexOf('fun initialize'));
    const ktNative = ktInit.indexOf('uniffi.native_agent_ffi.initWorkspace(');
    const ktAssign = ktInit.indexOf('initializedPaths = paths');
    expect(ktNative).toBeGreaterThan(-1);
    expect(ktAssign).toBeGreaterThan(ktNative);
    expect(ktAssign).toBeLessThan(ktInit.indexOf('call.resolve()'));

    const sw = swift();
    const swInit = sw.slice(sw.indexOf('@objc func initWorkspace'), sw.indexOf('func hardenAtRest'));
    const swNative = swInit.indexOf('try callInitWorkspace(');
    const swAssign = swInit.indexOf('self.initializedPaths = paths');
    expect(swNative).toBeGreaterThan(-1);
    expect(swAssign).toBeGreaterThan(swNative);
    expect(swAssign).toBeLessThan(swInit.indexOf('call.resolve()'));
  });

  it('both entry points reject workspace == agent root and auth/db inside the workspace', () => {
    // workspace == agent/ would put auth-profiles.json and agent.db inside
    // the agent-writable workspace; auth/db under the workspace does the
    // same one level down. All three paths must also be distinct. The guard
    // must run from initialize() too, not only initWorkspace().
    for (const [name, src, markers] of [
      ['kotlin', kotlin(), ['fun initWorkspace', 'fun initialize', 'private fun validateInitPaths']],
      ['swift', swift(), ['@objc func initWorkspace', '@objc func initialize', 'func validateInitPaths']],
    ] as const) {
      const [wsAt, initAt, guardAt] = markers.map((m) => src.indexOf(m));
      expect(wsAt, `${name} initWorkspace`).toBeGreaterThan(-1);
      expect(guardAt, `${name} validateInitPaths`).toBeGreaterThan(-1);
      // Guard invoked from both entry points (definition + 2 call sites).
      expect([...src.matchAll(/validateInitPaths\(/g)].length, `${name} guard call sites`).toBeGreaterThanOrEqual(3);
      expect(src.slice(wsAt, initAt)).toContain('validateInitPaths(');
      const guard = src.slice(guardAt, guardAt + 1800);
      // Three distinct paths.
      expect(guard, `${name} distinct`).toMatch(/toSet\(\)\.size|Set\(\[db, workspace, auth\]\)\.count/);
      // Workspace must not be the agent root itself.
      expect(guard, `${name} workspace != agentRoot`).toMatch(/workspace != agentRoot|workspacePath != agentRoot/);
      // Auth and db must not live inside the workspace (separator-aware).
      expect(guard, `${name} inside-workspace`).toMatch(/startsWith\(workspace \+|hasPrefix\(workspace \+ "\/"\)/);
      expect(guard, `${name} checks both files`).toMatch(/auth/);
      expect(guard, `${name} checks db`).toMatch(/db/);
    }
  });

  it('iOS validateInitPaths compares case-folded paths (APFS is case-insensitive)', () => {
    // Regression: workspace=agent/Workspace with auth=agent/workspace/auth.json
    // passed every case-sensitive check, yet on APFS both spellings name the
    // same directory — the auth store ended up inside the agent-writable
    // workspace. Every comparison in the guard (distinct, workspace != agent
    // root, db/auth inside workspace) must run on lowercased() paths.
    const sw = swift();
    const guard = sw.slice(sw.indexOf('func validateInitPaths'), sw.indexOf('func resolveConfigPath'));
    expect(guard.length).toBeGreaterThan(0);
    // db/workspace/auth are folded before any comparison uses them.
    for (const [name, idx] of [['db', 0], ['workspace', 1], ['auth', 2]] as const) {
      expect(guard, `${name} lowercased`).toMatch(
        new RegExp(`let ${name} = paths\\[${idx}\\]\\.lowercased\\(\\)|let folded = paths\\.map \\{ \\$0\\.lowercased\\(\\) \\}`),
      );
    }
    // The agent root is folded too, so workspace != agentRoot cannot be
    // bypassed with a case variant of the root itself.
    expect(guard, 'agentRoot lowercased').toMatch(/agentRoot[\s\S]{0,200}?\.lowercased\(\)/);
    // Distinctness runs on the folded values, never the raw spellings.
    expect(guard).not.toContain('Set(paths).count');
    expect(guard).toMatch(/Set\(\[db, workspace, auth\]\)\.count == 3|Set\(folded\)\.count == 3/);
    // Inside-workspace checks use the folded workspace prefix.
    expect(guard).toContain('!db.hasPrefix(workspace + "/")');
    expect(guard).toContain('!auth.hasPrefix(workspace + "/")');
    expect(guard).toContain('workspace != agentRoot');
  });

  it('initialize after initWorkspace (same paths, no handle yet) still creates the engine', () => {
    // Regression: initWorkspace(A) records initializedPaths but creates no
    // handle; initialize(A) then hit the same-paths no-op and resolved
    // without ever creating the engine, so every later call failed with
    // "not initialized". The no-op is only valid when a handle exists;
    // with no handle, initialize must fall through to normal creation.
    // Different paths stay refused either way.
    const kt = kotlin();
    const ktInit = kt.slice(kt.indexOf('fun initialize'), kt.indexOf('fun getRuntimeConfig'));
    expect(ktInit).not.toMatch(/if \(existing == paths\) call\.resolve\(\)/);
    const ktHandleCheck = ktInit.search(/handle != null/);
    expect(ktHandleCheck, 'kotlin handle check').toBeGreaterThan(-1);
    expect(ktHandleCheck).toBeLessThan(ktInit.indexOf('NativeAgentHandle(config)'));
    expect(ktInit).toMatch(/already initialized with different paths/);

    const sw = swift();
    const swInit = sw.slice(sw.indexOf('@objc func initialize'), sw.indexOf('@objc func getRuntimeConfig'));
    expect(swInit).not.toMatch(/if existing == paths \{\s*\n\s*call\.resolve\(\)/);
    const swHandleCheck = swInit.search(/handle != nil/);
    expect(swHandleCheck, 'swift handle check').toBeGreaterThan(-1);
    expect(swHandleCheck).toBeLessThan(swInit.indexOf('NativeAgentHandle(config:'));
    expect(swInit).toMatch(/already initialized with different paths/);
  });

  it('persisted config path is re-validated before background use', () => {
    const wake = read('plugins/native-agent/android/src/main/java/com/t6x/plugins/nativeagent/NativeWakeStore.kt');
    expect(wake).toMatch(/canonicalFile/);
    const runtime = read('plugins/native-agent/android/src/main/java/com/t6x/plugins/nativeagent/AgentRuntimeConfigStore.kt');
    expect(runtime).toMatch(/canonicalFile/);
  });
});

// ------------------------------------------------- F1b: auth store tighten
describe('F1b auth store tightening (SecureStore move deferred)', () => {
  it('masked status reveals at most 3 head + 2 tail characters', () => {
    const auth = read('plugins/native-agent/rust/native-agent-ffi/src/auth.rs');
    expect(auth).toContain('chars[..3]');
    expect(auth).not.toContain('chars[..7]');
    expect(auth).not.toContain('chars.len() - 4');
  });

  it('corrupt-store backup is forced owner-only', () => {
    const auth = read('plugins/native-agent/rust/native-agent-ffi/src/auth.rs');
    expect(auth).toMatch(/0o600[\s\S]{0,400}corrupt|corrupt[\s\S]{0,600}0o600/);
    expect(auth).toContain('set_permissions');
  });

  it('Android hardens auth/db files owner-only at initialize, like iOS hardenAtRest', () => {
    const src = read('plugins/native-agent/android/src/main/java/com/t6x/plugins/nativeagent/NativeAgentPlugin.kt');
    expect(src).toMatch(/hardenAtRest/);
    expect(src).toMatch(/setReadable\(true, true\)/);
    const calls = [...src.matchAll(/hardenAtRest\(/g)];
    expect(calls.length).toBeGreaterThanOrEqual(3); // definition + both entry points
  });
});
