import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// Batch C2 review blocking fixes (5). Behavioural harnesses (vm) where the
// code can run headless; the same scenario runs against the src module and
// the block spliced into www/agent.html so a rebuild cannot revert plumbing.

const root = path.resolve(__dirname, '..');
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');
const src = (name: string) => read(`tools/agent-html-src/${name}`);
function htmlBlock(name: string): string {
  const html = read('www/agent.html');
  const m = html.match(new RegExp(`/\\* @@BEGIN js:${name} \\*/\\n([\\s\\S]*?)/\\* @@END js:${name} \\*/`));
  if (!m) throw new Error(`no spliced block ${name} in www/agent.html`);
  return m[1];
}
const parseMaybeJSON = (v: any, dflt: any) => {
  if (v == null) return dflt;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return dflt; } }
  return v;
};

// ------------------------------------------------------------- blocking 1
describe('blocking 1: approval requestId plumbing survives the agent.html rebuild', () => {
  function loadApprovals(code: string) {
    const calls: any[] = [];
    const trayChildren: any[] = [];
    const fakeEl = (tag: string, attrs: any, ...kids: any[]) => ({
      tag, attrs, kids, hidden: false, parentNode: null as any,
      setAttribute(k: string, v: string) { this.attrs[k] = v; },
    });
    const sandbox: any = {
      console, parseMaybeJSON,
      toast: () => {}, icon: () => ({}),
      h: fakeEl,
      renderApprovalCard: (part: any) => ({ cardFor: part }),
      setChildren: (el: any, ...kids: any[]) => { trayChildren.length = 0; trayChildren.push(...kids); },
      prependKids: () => {},
      biometricCheck: async () => ({ ok: true }),
      DENIED_REASON: 'denied',
      engine: { has: () => true },
      nativeKit: () => null,
      eventLog: { add: () => {} },
      bridge: {
        respondToApproval: async (...a: any[]) => { calls.push(['respond', ...a]); return { delivered: true }; },
        respondToApprovalWithArgs: async (...a: any[]) => { calls.push(['withArgs', ...a]); return { delivered: true }; },
        setToolPermission: async () => {},
      },
    };
    sandbox.window = sandbox;
    vm.runInNewContext(code, sandbox);
    const api = sandbox.__approvals;
    const footer: any = { insertBefore: () => {} };
    const composerEl: any = { parentNode: footer };
    api.install({ chat: { mainId: 'chatA', items: new Map(), on: () => {} }, thread: { footer, composer: { el: composerEl } } });
    return { api, calls, trayChildren };
  }

  for (const [label, code] of [['src 12-approvals', () => src('12-approvals.js')], ['www/agent.html block', () => htmlBlock('12-approvals')]] as const) {
    it(`${label}: same toolCallId, two requestIds = two tray requests, answered by requestId`, async () => {
      const { api, calls, trayChildren } = loadApprovals(code());
      api.add({ toolCallId: 'tc1', requestId: 'req-1', toolName: 'bash', args: { cmd: 'one' }, sessionKey: 'chatA' });
      api.add({ toolCallId: 'tc1', requestId: 'req-2', toolName: 'bash', args: { cmd: 'two' }, sessionKey: 'chatA' });
      expect(api.list('chatA')).toHaveLength(2);
      expect(api.has('req-1')).toBe(true);
      expect(api.has('req-2')).toBe(true);
      // Two distinct card nodes, keyed per request (not merged by toolCallId).
      expect(trayChildren).toHaveLength(2);
      expect(trayChildren[0]).not.toBe(trayChildren[1]);
      const firstNode = trayChildren[0];
      api.add({ toolCallId: 'tc9', requestId: 'req-3', toolName: 'read', args: {}, sessionKey: 'chatA' });
      expect(trayChildren).toHaveLength(3);
      expect(trayChildren[0]).toBe(firstNode); // node reused, edits not wiped
      // The card part carries the requestId so the chat card path can answer it.
      expect(trayChildren[0].kids[0].cardFor.approval.requestId).toBe('req-1');
      await api.answer('req-2', { approved: true });
      expect(calls).toContainEqual(['respond', 'tc1', true, undefined, 'req-2']);
      expect(api.has('req-2')).toBe(false);
      expect(api.has('req-1')).toBe(true);
      await api.answer('req-1', { approved: true, modifiedArgs: { cmd: 'edited' } });
      expect(calls).toContainEqual(['withArgs', 'tc1', true, undefined, { cmd: 'edited' }, 'req-1']);
    });
  }

  function loadSubagentChat(code: string) {
    const approvals: any[] = [];
    class ThreadRuntime { cancelRun() {} retry() {} editUser() {} _sendRewound() {} }
    class ChatRuntime { submit() {} switchToThread() {} }
    const main: any = {
      subagentId: 'sub1', id: 'subagent:sub1', _run: {},
      onApproval: (a: any) => approvals.push(a),
      _startAssistant: () => {},
    };
    const chat: any = { main, mainId: 'subagent:sub1', on: () => {}, _onEvent: () => 'base' };
    const sandbox: any = {
      console, parseMaybeJSON, ThreadRuntime, ChatRuntime,
      nativeKit: () => null, engine: { has: () => true },
      bridge: { loadSession: async () => [] },
      Subagents: { records: new Map(), subscribe: () => {} },
      h: () => ({ hidden: false, replaceChildren: () => {}, querySelector: () => null }),
      icon: () => ({}), doc: { body: { dataset: {} } },
      eventLog: { add: () => {} }, toast: () => {},
      uid: () => 'u1', userTurnsBefore: () => 0,
    };
    sandbox.window = sandbox;
    vm.runInNewContext(code, sandbox);
    sandbox.__subagentChat.install({ chat, thread: { viewport: null, group: null, footer: null } });
    return { chat, approvals };
  }

  for (const [label, code] of [['src 13-subagent-chat', () => src('13-subagent-chat.js')], ['www/agent.html block', () => htmlBlock('13-subagent-chat')]] as const) {
    it(`${label}: approval_request forwards requestId into the sub-agent chat`, () => {
      const { chat, approvals } = loadSubagentChat(code());
      chat._onEvent({
        eventType: 'approval_request',
        payloadJson: JSON.stringify({ toolCallId: 'tc1', requestId: 'req-9', toolName: 'bash', args: {}, subagent: { id: 'sub1' }, subagentSessionKey: 'subagent:sub1' }),
      });
      expect(approvals).toHaveLength(1);
      expect(approvals[0].requestId).toBe('req-9');
    });
  }
});

// ------------------------------------------------------------- blocking 2
describe('blocking 2: vault MCP has===false is reachable; own-secret input clears last', () => {
  it('markMcpToken(name, false) writes false instead of deleting the flag', async () => {
    const prefs = new Map<string, any>();
    const sandbox: any = {
      console,
      ICONS: {},
      nativeKit: () => null,
      bridge: {
        prefsGet: async (k: string) => prefs.get(k) ?? null,
        prefsSet: async (k: string, v: any) => { prefs.set(k, v); },
      },
      h: () => ({}), icon: () => ({}), toast: () => {}, copyText: async () => true,
      redactSecrets: (s: string) => s, openDialog: () => ({ panel: { classList: { add: () => {} } }, close: () => {} }),
      confirmDialog: () => {}, iconButton: () => ({}), setChildren: () => {}, appendKids: () => {}, prependKids: () => {},
      doc: { querySelectorAll: () => [] },
      KEY_PROVIDERS: [], MCP_TOKEN_PREFIX: 'mcp.', loadMcpServers: async () => [],
    };
    sandbox.window = sandbox;
    vm.runInNewContext(src('20-vault.js'), sandbox);
    await sandbox.__vault.markMcpToken('srv', true);
    expect([...prefs.values()][0]).toEqual({ srv: true });
    await sandbox.__vault.markMcpToken('srv', false);
    const stored = [...prefs.values()][0];
    expect(Object.prototype.hasOwnProperty.call(stored, 'srv')).toBe(true);
    expect(stored.srv).toBe(false);
  });

  it('own-secret value input is cleared only after saveIndex succeeds', () => {
    const code = src('20-vault.js');
    const editOwn = code.slice(code.indexOf('function editOwn'), code.indexOf('function providerSection'));
    const secureSet = editOwn.indexOf('bridge.secureSet');
    const saveIndex = editOwn.indexOf('await saveIndex');
    const clear = editOwn.indexOf("value.value = '';", secureSet);
    expect(secureSet).toBeGreaterThan(-1);
    expect(saveIndex).toBeGreaterThan(secureSet);
    expect(clear).toBeGreaterThan(saveIndex);
  });
});

// ------------------------------------------------------------- blocking 3
describe('blocking 3: policy draft stash cannot lose work', () => {
  function loadPolicy() {
    let key = 'A';
    const actions: any[] = [];
    let validateGate: ((v: any) => void) | null = null;
    const docFor = (k: string) => ({
      rules: { rules: [{ id: `R_${k}`, enabled: true, priority: 10, if: { all: ['x == 1'] }, then: { policy: 'T1' } }] },
      settings: { policy_mode: 'auto' }, registry: [], fields: [{ field: 'x', operators: ['=='], type: 'string' }],
      proposals: [], events: [], pin: null,
    });
    const failFor = new Set<string>();
    const runtime = {
      action: async (action: string, params: any) => {
        actions.push([action, params]);
        if (action === 'policy.get') {
          if (failFor.has(params.sessionKey)) throw new Error('load failed');
          return docFor(params.sessionKey);
        }
        if (action === 'policy.validate') {
          if (validateGate) return new Promise((res) => { validateGate = ((g) => (v: any) => { g?.(v); res(v); })(validateGate as any); });
          return { valid: true };
        }
        if (action === 'policy.save') return { saved: true };
        if (action === 'policy.metrics') return {};
        return {};
      },
    };
    const handlers: Record<string, Function> = {};
    const el: any = {
      isConnected: true, innerHTML: '', scrollTop: 0,
      addEventListener: (t: string, fn: Function) => { handlers[t] = fn; },
      contains: () => false, querySelectorAll: () => [], querySelector: () => null,
    };
    const sandbox: any = {
      console, setTimeout, clearTimeout,
      document: { documentElement: { lang: 'en' }, activeElement: null, addEventListener: () => {} },
      navigator: { language: 'en' },
    };
    sandbox.window = sandbox;
    sandbox.__features = ['contextPolicy'];
    sandbox.__contextTree = { activeKey: () => key, state: () => ({ items: [] }) };
    sandbox.__runtime = runtime;
    sandbox.confirm = () => true;
    vm.runInNewContext(src('59-context-policy.js'), sandbox);
    const api = sandbox.__contextPolicies;
    const tick = () => new Promise((r) => setTimeout(r, 0));
    return {
      api, el, actions, failFor, tick,
      setKey: (k: string) => { key = k; },
      html: () => el.innerHTML as string,
      disableRule: () => handlers.change({ target: { dataset: { cpIn: 'rule-enabled', i: '0' }, checked: false } }),
      typeJson: (v: string) => handlers.input({ target: { dataset: { cpIn: 'json' }, value: v, closest: () => null } }),
      clickSave: () => handlers.click({ target: { disabled: false, dataset: { cp: 'rules-save' }, closest: () => ({ disabled: false, dataset: { cp: 'rules-save' } }) } }),
      gateValidate: () => { validateGate = () => {}; },
      releaseValidate: (v: any) => { const g = validateGate; validateGate = null; g?.(v); },
    };
  }

  it('dataKey is tracked even while data is null: a draft made during a failed load is stashed, the other chat draft restored', async () => {
    const p = loadPolicy();
    p.api.mount(p.el);
    await p.tick(); await p.tick();
    expect(p.html()).toContain('R_A');
    p.disableRule(); // draft in A (R_A disabled)
    expect(p.html()).toContain('cp-rule-off');
    p.setKey('B');
    p.failFor.add('B');
    await p.api.refresh(); // B load fails: data stays null
    p.disableRule(); // draft made in B while data is null
    p.setKey('A');
    await p.api.refresh();
    // A's own draft is back, not B's empty draft.
    expect(p.html()).toContain('R_A');
    expect(p.html()).toContain('cp-rule-off');
  });

  it('restored jsonText is not wiped by the refresh that restores it', async () => {
    const p = loadPolicy();
    p.api.mount(p.el);
    await p.tick(); await p.tick();
    p.typeJson('{"rules":[],"marker":"keepme"}');
    p.setKey('B');
    await p.api.refresh();
    p.setKey('A');
    await p.api.refresh();
    expect(p.html()).toContain('keepme');
  });

  it('saveDoc captures its chat and draft: switching mid-save cannot clear the other chat draft or save into it', async () => {
    const p = loadPolicy();
    p.api.mount(p.el);
    await p.tick(); await p.tick();
    p.disableRule(); // A draft
    p.gateValidate();
    p.clickSave();
    await p.tick();
    p.setKey('B');
    await p.api.refresh();
    p.disableRule(); // B draft, made while A's save is in flight
    expect(p.html()).toContain('cp-rule-off');
    p.releaseValidate({ valid: true });
    await p.tick(); await p.tick(); await p.tick();
    const save = p.actions.find(([a]) => a === 'policy.save');
    expect(save?.[1]?.sessionKey).toBe('A');
    // B's draft survived A's save completing.
    expect(p.html()).toContain('R_B');
    expect(p.html()).toContain('cp-rule-off');
    expect(p.html()).toContain('Unsaved changes');
    // A's draft was saved and cleared.
    p.setKey('A');
    await p.api.refresh();
    expect(p.html()).toContain('R_A');
    expect(p.html()).not.toContain('Unsaved changes');
  });
});

// ------------------------------------------------------------- blocking 4
describe('blocking 4: focus restore lands on the exact element', () => {
  function fakeEl(tagName: string, dataset: any, className: string, aria: string | null) {
    return {
      tagName, dataset, className, focused: false,
      getAttribute: (k: string) => (k === 'aria-label' ? aria : null),
      matches: (sel: string) => sel.split(',').some((part) => part.trim() !== '[tabindex]' && tagName === part.trim().toUpperCase()),
      focus() { this.focused = true; },
    };
  }
  function loadPolicyPaint() {
    let candidates: any[] = [];
    const handlers: Record<string, Function> = {};
    const el: any = {
      isConnected: true, innerHTML: '', scrollTop: 0,
      addEventListener: (t: string, fn: Function) => { handlers[t] = fn; },
      contains: () => true,
      querySelectorAll: () => candidates,
      querySelector: () => null,
    };
    const sandbox: any = {
      console, setTimeout, clearTimeout,
      document: { documentElement: { lang: 'en' }, activeElement: null, addEventListener: () => {} },
      navigator: { language: 'en' },
    };
    sandbox.window = sandbox;
    sandbox.__features = ['contextPolicy'];
    sandbox.__contextTree = { activeKey: () => 'A', state: () => ({ items: [] }) };
    sandbox.__runtime = {
      action: async (action: string) => action === 'policy.get'
        ? { rules: { rules: [] }, settings: { policy_mode: 'auto' }, registry: [], fields: [{ field: 'x', operators: ['=='], type: 'string' }], proposals: [], events: [], pin: null }
        : {},
    };
    vm.runInNewContext(src('59-context-policy.js'), sandbox);
    return {
      api: sandbox.__contextPolicies, el, sandbox,
      setCandidates: (c: any[]) => { candidates = c; },
      tick: () => new Promise((r) => setTimeout(r, 0)),
    };
  }

  it('mode button, duplicate dirty-bar button, checkbox and rank-labelled drag handle restore exactly', async () => {
    const p = loadPolicyPaint();
    p.api.mount(p.el);
    await p.tick(); await p.tick();

    // Mode: three buttons share data-cp="mode"; data-mode must tell them apart.
    let cands = ['off', 'manual', 'auto'].map((m) => fakeEl('BUTTON', { cp: 'mode', mode: m }, 'cp-seg-btn', null));
    p.sandbox.document.activeElement = cands[2];
    p.setCandidates(cands);
    p.api.refresh();
    await p.tick(); await p.tick();
    expect(cands[2].focused).toBe(true);
    expect(cands[0].focused).toBe(false);

    // Dirty bar appears twice (Rules + Exclusions): the second Save keeps focus.
    cands = [0, 1].map(() => fakeEl('BUTTON', { cp: 'rules-save' }, 'cp-btn cp-btn-primary', null));
    p.sandbox.document.activeElement = cands[1];
    p.setCandidates(cands);
    p.api.refresh();
    await p.tick(); await p.tick();
    expect(cands[1].focused).toBe(true);
    expect(cands[0].focused).toBe(false);

    // Exclusion checkbox: same id under another kind must not steal focus.
    cands = [
      fakeEl('INPUT', { cpIn: 'ex', kind: 'categories', id: 'files' }, '', null),
      fakeEl('INPUT', { cpIn: 'ex', kind: 'groups', id: 'files' }, '', null),
    ];
    (cands[0] as any).type = 'checkbox'; (cands[1] as any).type = 'checkbox';
    p.sandbox.document.activeElement = cands[1];
    p.setCandidates(cands);
    p.api.refresh();
    await p.tick(); await p.tick();
    expect(cands[1].focused).toBe(true);
    expect(cands[0].focused).toBe(false);

    // State-dependent aria-label: the drag handle's rank changes after a
    // reorder; the same rule's handle must still be found.
    const before = fakeEl('BUTTON', { cpDrag: '1', i: '0' }, 'cp-drag', 'Order the engine tries them: R_A (Tried #1)');
    cands = [
      fakeEl('BUTTON', { cpDrag: '1', i: '1' }, 'cp-drag', 'Order the engine tries them: R_B (Tried #1)'),
      fakeEl('BUTTON', { cpDrag: '1', i: '0' }, 'cp-drag', 'Order the engine tries them: R_A (Tried #2)'),
    ];
    p.sandbox.document.activeElement = before;
    // First paint pass reads the pre-rebuild list (with `before` in it);
    // emulate by returning [before] once, then the rebuilt candidates.
    let first = true;
    p.el.querySelectorAll = () => { if (first) { first = false; return [before]; } return cands; };
    p.api.refresh();
    await p.tick(); await p.tick();
    expect(cands[1].focused).toBe(true);
    expect(cands[0].focused).toBe(false);
  });

  it('58 context tree uses the same all-dataset + class + normalized-aria focus key', () => {
    const code = src('58-context-tree.js');
    const paint = code.slice(code.indexOf('const focusKeyOf'), code.indexOf('function paint(force)') + 2600);
    expect(paint.slice(0, 2600)).toMatch(/className/);
    expect(paint.slice(0, 2600)).toMatch(/Object\.entries\(.*dataset/);
    expect(code).toMatch(/Leave out|Include/); // state-dependent labels exist…
    expect(paint.slice(0, 2600)).toMatch(/normali[sz]e|replace\(/); // …and are normalized in the key
  });
});

// ------------------------------------------------------------- blocking 5
describe('blocking 5: ProFit aria state matches the visual state', () => {
  const code = read('www/profit.html');
  it('active week freq-dots are aria-pressed=true, and loading a habit syncs aria-pressed', () => {
    expect(code).not.toContain('freq-dot active" role="button" tabindex="0" aria-pressed="false"');
    const week = code.slice(code.indexOf("querySelectorAll('#freqWeek .freq-dot')"));
    expect(week.slice(0, 400)).toContain("setAttribute('aria-pressed'");
  });
  it('month freq-dots are generated with role, tabindex and aria-pressed (both generators)', () => {
    const gens = [...code.matchAll(/d\.className = 'freq-dot/g)];
    expect(gens.length).toBeGreaterThanOrEqual(2);
    for (const g of gens) {
      const block = code.slice(g.index, g.index + 420);
      expect(block).toContain("setAttribute('role', 'button')");
      expect(block).toContain('tabIndex = 0');
      expect(block).toContain("setAttribute('aria-pressed'");
    }
  });
  it('group-pill click updates aria-pressed on every pill', () => {
    const at = code.indexOf('pill.onclick', code.indexOf('group-pill ${isActive'));
    const block = code.slice(at, at + 420);
    expect(block).toContain("setAttribute('aria-pressed'");
  });
  it('toggleDot keeps aria-pressed in sync (behavioural)', () => {
    const fn = code.slice(code.indexOf('function toggleDot'), code.indexOf('\n}', code.indexOf('function toggleDot')) + 2);
    const sandbox: any = { document: { getElementById: () => null }, calcGrowth: () => {} };
    vm.runInNewContext(fn, sandbox);
    const attrs: Record<string, string> = {};
    const classes = new Set(['freq-dot', 'active']);
    const el = {
      classList: { toggle: (c: string) => (classes.has(c) ? classes.delete(c) : classes.add(c)), contains: (c: string) => classes.has(c) },
      setAttribute: (k: string, v: string) => { attrs[k] = v; },
    };
    sandbox.toggleDot(el);
    expect(attrs['aria-pressed']).toBe('false');
    sandbox.toggleDot(el);
    expect(attrs['aria-pressed']).toBe('true');
  });
});

// ------------------------------------------------------------- blocking 6
describe('blocking 6: policy builder async callbacks capture their chat', () => {
  function loadPolicyAsync() {
    let key = 'A';
    const actions: any[] = [];
    const gates = new Map<string, { res: Function; rej: Function }>();
    let gated = new Set<string>();
    const docFor = (k: string) => ({
      rules: { rules: [{ id: `R_${k}`, enabled: true, priority: 10, if: { all: ['x == 1'] }, then: { policy: 'T1' } }] },
      settings: { policy_mode: 'auto' }, registry: [], fields: [{ field: 'x', operators: ['=='], type: 'string' }],
      proposals: [], events: [], pin: null,
    });
    const runtime = {
      action: async (action: string, params: any) => {
        actions.push([action, params]);
        if (gated.has(action)) return new Promise((res, rej) => gates.set(action, { res, rej }));
        if (action === 'policy.get') return docFor(params.sessionKey);
        if (action === 'policy.validate') return { valid: true };
        if (action === 'policy.preview') return { valid: true, policy: 'T1', policyName: 'SameChatPreview' };
        return {};
      },
    };
    const handlers: Record<string, Function> = {};
    const el: any = {
      isConnected: true, innerHTML: '', scrollTop: 0,
      addEventListener: (t: string, fn: Function) => { handlers[t] = fn; },
      contains: () => false, querySelectorAll: () => [], querySelector: () => null,
    };
    const sandbox: any = {
      console, setTimeout, clearTimeout,
      document: { documentElement: { lang: 'en' }, activeElement: null, addEventListener: () => {} },
      navigator: { language: 'en' },
    };
    sandbox.window = sandbox;
    sandbox.__features = ['contextPolicy'];
    sandbox.__contextTree = { activeKey: () => key, state: () => ({ items: [] }) };
    sandbox.__runtime = runtime;
    sandbox.confirm = () => true;
    vm.runInNewContext(src('59-context-policy.js'), sandbox);
    const tick = () => new Promise((r) => setTimeout(r, 0));
    return {
      api: sandbox.__contextPolicies, el, actions, tick,
      setKey: (k: string) => { key = k; },
      html: () => el.innerHTML as string,
      gate: (a: string) => { gated.add(a); },
      release: (a: string, v: any) => { gated.delete(a); gates.get(a)?.res(v); },
      reject: (a: string, e: any) => { gated.delete(a); gates.get(a)?.rej(e); },
      click: (cp: string) => handlers.click({ target: { disabled: false, dataset: { cp }, closest: () => ({ disabled: false, dataset: { cp } }) } }),
      typeBuilderId: (v: string) => handlers.input({ target: { dataset: { cpIn: 'b-id' }, value: v, closest: () => null } }),
      typeJson: (v: string) => handlers.input({ target: { dataset: { cpIn: 'json' }, value: v, closest: () => null } }),
      disableRule: () => handlers.change({ target: { dataset: { cpIn: 'rule-enabled', i: '0' }, checked: false } }),
      async mountA() { this.api.mount(el); await tick(); await tick(); },
      async switchTo(k: string) { key = k; await this.api.refresh(); await tick(); },
    };
  }

  it('b-add-rule finishing after a chat switch stashes the doc for its own chat, jsonText intact, live chat untouched', async () => {
    const p = loadPolicyAsync();
    await p.mountA();
    p.typeJson('{"rules":[],"marker":"keepmeA"}');
    p.typeBuilderId('NEW_A');
    p.gate('policy.validate');
    p.click('b-add-rule');
    await p.tick();
    expect(p.actions.find(([a]) => a === 'policy.validate')?.[1]?.sessionKey).toBe('A');
    await p.switchTo('B');
    p.disableRule(); // B draft
    p.typeJson('{"rules":[],"marker":"keepmeB"}');
    p.typeBuilderId('BUILDER_B');
    p.release('policy.validate', { valid: true });
    await p.tick(); await p.tick();
    await p.api.refresh(); // repaint B: whatever survived is what shows
    // Live (B) draft/json/builder untouched by A's completion.
    expect(p.html()).toContain('R_B');
    expect(p.html()).toContain('cp-rule-off');
    expect(p.html()).toContain('keepmeB');
    expect(p.html()).toContain('BUILDER_B');
    expect(p.html()).not.toContain('NEW_A');
    // Back in A: the added rule is in the stashed draft, typed JSON intact.
    await p.switchTo('A');
    expect(p.html()).toContain('NEW_A');
    expect(p.html()).toContain('keepmeA');
    expect(p.html()).toContain('Unsaved changes');
  });

  it('b-validate / json-validate errors and transport errors show only in the chat that asked', async () => {
    const p = loadPolicyAsync();
    await p.mountA();
    p.typeBuilderId('RULE_A');
    p.gate('policy.validate');
    p.click('b-validate');
    await p.tick();
    await p.switchTo('B');
    p.typeBuilderId('BUILDER_B');
    p.release('policy.validate', { valid: false, errors: [{ path: 'x', message: 'badA' }] });
    await p.tick(); await p.tick();
    await p.api.refresh();
    expect(p.html()).not.toContain('badA');
    expect(p.html()).toContain('BUILDER_B');

    const q = loadPolicyAsync();
    await q.mountA();
    q.typeJson('{"rules":[]}');
    q.gate('policy.validate');
    q.click('json-validate');
    await q.tick();
    await q.switchTo('B');
    q.typeJson('{"rules":[],"marker":"keepmeB"}');
    q.release('policy.validate', { valid: false, errors: [{ path: '$', message: 'badJsonA' }] });
    await q.tick(); await q.tick();
    await q.api.refresh();
    expect(q.html()).not.toContain('badJsonA');
    expect(q.html()).toContain('keepmeB');

    const r = loadPolicyAsync();
    await r.mountA();
    r.typeJson('{"rules":[]}');
    r.gate('policy.validate');
    r.click('json-validate');
    await r.tick();
    await r.switchTo('B');
    r.reject('policy.validate', new Error('boomA'));
    await r.tick(); await r.tick();
    expect(r.html()).not.toContain('boomA');
    expect(r.api.error()).toBeFalsy();
  });

  it('b-preview finishing after a chat switch does not paint into the new chat; same-chat preview still shows', async () => {
    const p = loadPolicyAsync();
    await p.mountA();
    p.gate('policy.preview');
    p.click('b-preview');
    await p.tick();
    expect(p.actions.find(([a]) => a === 'policy.preview')?.[1]?.sessionKey).toBe('A');
    await p.switchTo('B');
    p.release('policy.preview', { valid: true, policy: 'T1', policyName: 'PreviewA' });
    await p.tick(); await p.tick();
    expect(p.html()).not.toContain('PreviewA');
    expect(p.html()).toContain('R_B');

    const q = loadPolicyAsync();
    await q.mountA();
    q.click('b-preview');
    await q.tick(); await q.tick();
    expect(q.html()).toContain('SameChatPreview');
  });

  it('b-add-rule with no interim edit still applies in the same chat and resets the builder', async () => {
    const p = loadPolicyAsync();
    await p.mountA();
    p.typeBuilderId('NEW_A');
    p.click('b-add-rule');
    await p.tick(); await p.tick();
    expect(p.html()).toContain('data-rule="NEW_A"');
    expect(p.html()).not.toContain('value="NEW_A"');
    expect(p.html()).toContain('Unsaved changes');
  });

  it('b-add-rule finishing after an interim draft edit keeps the edit and the builder, and does not apply the stale doc', async () => {
    const p = loadPolicyAsync();
    await p.mountA();
    p.typeBuilderId('NEW_A');
    p.gate('policy.validate');
    p.click('b-add-rule');
    await p.tick();
    p.disableRule(); // interim draft edit while validate is in flight
    p.release('policy.validate', { valid: true });
    await p.tick(); await p.tick();
    expect(p.html()).toContain('cp-rule-off'); // interim edit survived
    expect(p.html()).toContain('value="NEW_A"'); // builder kept for a re-add
    expect(p.html()).not.toContain('data-rule="NEW_A"'); // stale doc not applied
    expect(p.html()).toContain('Changed while validating');
  });

  it('b-add-rule finishing after an interim JSON edit keeps the typed JSON and the builder', async () => {
    const p = loadPolicyAsync();
    await p.mountA();
    p.typeBuilderId('NEW_A');
    p.gate('policy.validate');
    p.click('b-add-rule');
    await p.tick();
    p.typeJson('{"rules":[],"marker":"interimJson"}'); // interim JSON edit
    p.release('policy.validate', { valid: true });
    await p.tick(); await p.tick();
    expect(p.html()).toContain('interimJson');
    expect(p.html()).toContain('value="NEW_A"');
    expect(p.html()).not.toContain('data-rule="NEW_A"');
    expect(p.html()).toContain('Changed while validating');
  });

  it('b-add-rule finishing after an interim builder edit keeps the edited builder, stale rule not applied', async () => {
    const p = loadPolicyAsync();
    await p.mountA();
    p.typeBuilderId('NEW_A');
    p.gate('policy.validate');
    p.click('b-add-rule');
    await p.tick();
    p.typeBuilderId('EDITED_A'); // interim builder edit
    p.release('policy.validate', { valid: true });
    await p.tick(); await p.tick();
    expect(p.html()).toContain('value="EDITED_A"');
    expect(p.html()).not.toContain('data-rule="NEW_A"');
    expect(p.html()).not.toContain('data-rule="EDITED_A"');
    expect(p.html()).toContain('Changed while validating');
  });
});

// ------------------------------------------------------------- blocking 7
describe('blocking 7: focus capture covers div[tabindex] select rows (Space)', () => {
  const matchesFocusable = (tagName: string, tabindex: string | null) => (sel: string) =>
    sel.split(',').some((part) => {
      const s = part.trim();
      return s === '[tabindex]' ? tabindex != null : tagName === s.toUpperCase();
    });

  it('59 paint restores focus to a div[tabindex] row even when its ct-state class flipped', async () => {
    let candidates: any[] = [];
    const el: any = {
      isConnected: true, innerHTML: '', scrollTop: 0,
      addEventListener: () => {}, contains: () => true,
      querySelectorAll: () => candidates, querySelector: () => null,
    };
    const sandbox: any = {
      console, setTimeout, clearTimeout,
      document: { documentElement: { lang: 'en' }, activeElement: null, addEventListener: () => {} },
      navigator: { language: 'en' },
    };
    sandbox.window = sandbox;
    sandbox.__features = ['contextPolicy'];
    sandbox.__contextTree = { activeKey: () => 'A', state: () => ({ items: [] }) };
    sandbox.__runtime = {
      action: async (action: string) => action === 'policy.get'
        ? { rules: { rules: [] }, settings: { policy_mode: 'auto' }, registry: [], fields: [{ field: 'x', operators: ['=='], type: 'string' }], proposals: [], events: [], pin: null }
        : {},
    };
    vm.runInNewContext(src('59-context-policy.js'), sandbox);
    const tick = () => new Promise((r) => setTimeout(r, 0));
    sandbox.__contextPolicies.mount(el);
    await tick(); await tick();

    const row = (actId: string, cls: string) => ({
      tagName: 'DIV', dataset: { actId }, className: cls, focused: false,
      getAttribute: (k: string) => (k === 'tabindex' ? '0' : null),
      matches: matchesFocusable('DIV', '0'),
      focus() { this.focused = true; },
    });
    // Space on the select row toggles it and repaints: the rebuilt row may
    // carry a different ct-state-* class, but it is the same row.
    const before = row('turn::1', 'ct-item cc-row cc-actrow ct-state-in');
    const after = row('turn::1', 'ct-item cc-row cc-actrow ct-state-out');
    const other = row('turn::2', 'ct-item cc-row cc-actrow ct-state-in');
    sandbox.document.activeElement = before;
    let first = true;
    el.querySelectorAll = () => { if (first) { first = false; return [before, other]; } return [after, other]; };
    sandbox.__contextPolicies.refresh();
    await tick(); await tick();
    expect(after.focused).toBe(true);
    expect(other.focused).toBe(false);
  });

  it('58 and 59 capture via matches(FOCUSABLE), filter ct-state-*, and select rows are Space-focusable', () => {
    for (const name of ['58-context-tree.js', '59-context-policy.js']) {
      const code = src(name);
      expect(code).toContain('matches(FOCUSABLE)');
      expect(code).not.toMatch(/\/\^\(BUTTON\|INPUT\|SELECT\|TEXTAREA\|SUMMARY\)\$\/\.test\(a\.tagName\)/);
      const keyFn = code.slice(code.indexOf('const focusKeyOf'), code.indexOf('const FOCUSABLE'));
      expect(keyFn).toContain('ct-state-');
    }
    const tree = src('58-context-tree.js');
    // Space/Enter on a focused select row toggles selection and repaints…
    expect(tree).toMatch(/act\.select && \(e\.key === ' ' \|\| e\.key === 'Enter'\) && e\.target === row/);
    // …and every selectable row kind (turn, segment, summary, leaf item)
    // renders tabindex="0" in select mode so Space can reach it.
    expect(tree.match(/act\.select \? ' tabindex="0"' : ''/g)?.length).toBeGreaterThanOrEqual(4);
  });
});

// ------------------------------------------------------------- blocking 8
describe('blocking 8: ProFit growth switch aria-checked syncs on habit load', () => {
  const code = read('www/profit.html');
  function loadGrowth(enabled: boolean, startChecked: string) {
    const at = code.indexOf('const gData = h.growth');
    const block = code.slice(at, code.indexOf("document.getElementById('gFreq')", at));
    const mk = () => {
      const classes = new Set<string>();
      const attrs: Record<string, string> = { 'aria-checked': startChecked };
      return {
        attrs,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => { attrs[k] = v; },
      };
    };
    const sw = mk(); const bd = mk();
    const sandbox: any = {
      h: { growth: { enabled, freq: 7, step: 1, unit: 'val' } },
      document: { getElementById: (id: string) => (id === 'gSwitch' ? sw : bd) },
    };
    vm.runInNewContext(block, sandbox);
    return { sw, bd };
  }
  it('loading an enabled habit sets aria-checked=true and shows the body', () => {
    const { sw, bd } = loadGrowth(true, 'false');
    expect(sw.classList.contains('active')).toBe(true);
    expect(bd.classList.contains('show')).toBe(true);
    expect(sw.attrs['aria-checked']).toBe('true');
  });
  it('loading a disabled habit sets aria-checked=false and hides the body', () => {
    const { sw, bd } = loadGrowth(false, 'true');
    expect(sw.classList.contains('active')).toBe(false);
    expect(bd.classList.contains('show')).toBe(false);
    expect(sw.attrs['aria-checked']).toBe('false');
  });
});

// ------------------------------------------------------------- blocking 9
describe('blocking 9: builder editing index cannot go stale and overwrite another rule', () => {
  function loadPolicyRules() {
    let key = 'A';
    const actions: any[] = [];
    const gates = new Map<string, { res: Function; rej: Function }>();
    const gated = new Set<string>();
    const rule = (id: string, priority: number) => ({ id, enabled: true, priority, if: { all: ['x == 1'] }, then: { policy: 'T1' } });
    const docFor = (k: string) => ({
      rules: { rules: k === 'A' ? [rule('R0', 30), rule('R1', 20), rule('R2', 10)] : [rule('R_B', 10)] },
      settings: { policy_mode: 'auto' }, registry: [], fields: [{ field: 'x', operators: ['=='], type: 'string' }],
      proposals: [], events: [], pin: null,
    });
    const runtime = {
      action: async (action: string, params: any) => {
        actions.push([action, params]);
        if (gated.has(action)) return new Promise((res, rej) => gates.set(action, { res, rej }));
        if (action === 'policy.get') return docFor(params.sessionKey);
        if (action === 'policy.validate') return { valid: true };
        return {};
      },
    };
    const handlers: Record<string, Function> = {};
    const el: any = {
      isConnected: true, innerHTML: '', scrollTop: 0,
      addEventListener: (t: string, fn: Function) => { handlers[t] = fn; },
      contains: () => false, querySelectorAll: () => [], querySelector: () => null,
    };
    const sandbox: any = {
      console, setTimeout, clearTimeout,
      document: { documentElement: { lang: 'en' }, activeElement: null, addEventListener: () => {} },
      navigator: { language: 'en' },
    };
    sandbox.window = sandbox;
    sandbox.__features = ['contextPolicy'];
    sandbox.__contextTree = { activeKey: () => key, state: () => ({ items: [] }) };
    sandbox.__runtime = runtime;
    sandbox.confirm = () => true;
    vm.runInNewContext(src('59-context-policy.js'), sandbox);
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const click = (cp: string, i?: string) => handlers.click({
      target: { disabled: false, dataset: { cp, i }, closest: () => ({ disabled: false, dataset: { cp, i } }) },
    });
    return {
      api: sandbox.__contextPolicies, el, actions, tick, click,
      html: () => el.innerHTML as string,
      gate: (a: string) => { gated.add(a); },
      release: (a: string, v: any) => { gated.delete(a); gates.get(a)?.res(v); },
      editRule: (i: string) => click('rule-edit', i),
      deleteRule: (i: string) => click('rule-del', i),
      setBuilderPriority: (v: string) => handlers.input({ target: { dataset: { cpIn: 'b-priority' }, value: v, closest: () => null } }),
      ruleCount: (id: string) => (el.innerHTML.match(new RegExp(`data-rule="${id}"`, 'g')) || []).length,
      builderBtn: () => (el.innerHTML.match(/data-cp="b-add-rule"[^>]*>([^<]*)</) || [])[1],
      async mountA() { this.api.mount(el); await tick(); await tick(); },
      async switchTo(k: string) { key = k; await this.api.refresh(); await tick(); },
    };
  }

  it('gated validate + interim delete of an earlier rule + re-add: R2 survives, edited R1 updated in place', async () => {
    const p = loadPolicyRules();
    await p.mountA();
    p.editRule('1'); // R1, editing = 1
    p.setBuilderPriority('99');
    p.gate('policy.validate');
    p.click('b-add-rule');
    await p.tick();
    p.deleteRule('0'); // interim: R0 gone, draft is [R1, R2]
    p.release('policy.validate', { valid: true });
    await p.tick(); await p.tick();
    expect(p.html()).toContain('Changed while validating');
    p.click('b-add-rule'); // re-add with the kept builder
    await p.tick(); await p.tick();
    expect(p.ruleCount('R0')).toBe(0);
    expect(p.ruleCount('R1')).toBe(1); // not [R1, R1]
    expect(p.ruleCount('R2')).toBe(1); // R2 not silently overwritten
    expect(p.html()).toContain('value="99"'); // the edit landed on R1
  });

  it('no async: edit R1, delete earlier R0, then add: R2 survives', async () => {
    const p = loadPolicyRules();
    await p.mountA();
    p.editRule('1');
    p.setBuilderPriority('99');
    p.deleteRule('0');
    p.click('b-add-rule');
    await p.tick(); await p.tick();
    expect(p.ruleCount('R0')).toBe(0);
    expect(p.ruleCount('R1')).toBe(1);
    expect(p.ruleCount('R2')).toBe(1);
    expect(p.html()).toContain('value="99"');
  });

  it('edited rule itself deleted before add: the rule is appended, R0 and R2 survive', async () => {
    const p = loadPolicyRules();
    await p.mountA();
    p.editRule('1');
    p.setBuilderPriority('99');
    p.deleteRule('1'); // R1 itself gone, draft is [R0, R2]
    p.click('b-add-rule');
    await p.tick(); await p.tick();
    expect(p.ruleCount('R0')).toBe(1);
    expect(p.ruleCount('R1')).toBe(1);
    expect(p.ruleCount('R2')).toBe(1);
    expect(p.html()).toContain('value="99"');
  });

  it('cross-chat stash: stale completion re-resolves the stashed builder (edited rule deleted => Add, not Save)', async () => {
    const p = loadPolicyRules();
    await p.mountA();
    p.editRule('1');
    p.setBuilderPriority('99');
    p.gate('policy.validate');
    p.click('b-add-rule');
    await p.tick();
    await p.switchTo('B'); // A's work stashed
    await p.switchTo('A');
    p.deleteRule('1'); // edited rule itself deleted while validate in flight
    await p.switchTo('B'); // updated A work stashed again
    p.release('policy.validate', { valid: true });
    await p.tick(); await p.tick();
    await p.switchTo('A');
    expect(p.html()).toContain('Changed while validating');
    expect(p.builderBtn()).toBe('Add rule'); // editing re-resolved to -1 in the stash
    p.click('b-add-rule');
    await p.tick(); await p.tick();
    expect(p.ruleCount('R0')).toBe(1);
    expect(p.ruleCount('R1')).toBe(1);
    expect(p.ruleCount('R2')).toBe(1);
    expect(p.html()).toContain('value="99"');
  });
});
