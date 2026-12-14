import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// Batch D (UX simplification, English-only). Presentation/organization only:
// plain-English labels with the T-code small beside, Policy/Swarm progressive
// disclosure (Advanced collapsed by default, every control still reachable),
// the broken Bangla language option removed (the app UI is always English),
// Agent first in the tab bar and on first launch, and a toast for the
// engine's state.corrupt_quarantined notice.

const root = path.resolve(__dirname, '..');
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');
const src = (name: string) => read(`tools/agent-html-src/${name}`);
const BENGALI = /[\u0980-\u09FF]/;

function loadModule(file: string, sandbox: Record<string, unknown>) {
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, ...sandbox });
  vm.runInContext(read(file), ctx, { filename: file });
  return ctx as any;
}

describe('English-only: no broken language/Bangla option', () => {
  it('Appearance has no language choice and forces lang="en" even over a saved bn', () => {
    const store = new Map<string, string>([['app.appearance.v1', JSON.stringify({ theme: 'dark', lang: 'bn' })]]);
    const attrs = new Map<string, string>();
    const documentStub: any = {
      documentElement: { setAttribute: (k: string, v: string) => attrs.set(k, v) },
      readyState: 'complete',
      querySelector: () => null,
      addEventListener: () => {},
    };
    const windowStub: any = { document: documentStub };
    const ctx = loadModule('tools/agent-html-src/61-settings-shell.js', {
      window: windowStub,
      document: documentStub,
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
    });
    const appearance = windowStub.__appearance;
    expect(appearance).toBeTruthy();
    expect(Object.keys(appearance.choices())).not.toContain('lang');
    expect(appearance.keys).not.toContain('lang');
    expect(appearance.state().lang).toBeUndefined();
    expect(appearance.set('lang', 'bn').ok).toBe(false);
    appearance.apply();
    expect(attrs.get('lang')).toBe('en');
    expect(ctx).toBeTruthy();
  });

  it('61/59 sources carry no Bengali UI strings and no bn label table', () => {
    for (const f of ['61-settings-shell.js', '59-context-policy.js']) {
      expect(src(f), f).not.toMatch(BENGALI);
      expect(src(f), f).not.toMatch(/\bbn\s*:/);
    }
    expect(src('59-context-policy.js')).not.toContain('__policyLang');
    expect(src('61-settings-shell.js')).not.toContain("'bn'");
  });

  it('every main page declares lang="en"', () => {
    for (const p of ['index', 'home', 'academic', 'agent', 'calendar', 'more', 'browser', 'openshelf', 'profit', 'reminder', 'store']) {
      expect(read(`www/${p}.html`), p).toMatch(/<html lang="en"/);
    }
  });
});

describe('Policy screen: plain English + accordion', () => {
  const policy = src('59-context-policy.js');

  it('plain-English names exist for every T-code, T-code kept small beside', () => {
    const windowStub: any = { __features: ['contextPolicy'] };
    loadModule('tools/agent-html-src/59-context-policy.js', {
      window: windowStub,
      document: { documentElement: { lang: 'en' }, addEventListener: () => {} },
      navigator: { language: 'en' },
    });
    const cp = windowStub.__contextPolicies;
    expect(cp.plainName('T1')).toMatch(/economical/i);
    // T4 in the engine is NoSearchData: full context, earlier raw search
    // results trimmed to one line (context_policy/registry.rs) — the plain
    // name must say that, never a vague "Balanced".
    expect(cp.plainName('T4')).toMatch(/almost full/i);
    expect(cp.plainName('T4')).toMatch(/trimmed/i);
    expect(cp.plainName('T4')).not.toMatch(/balanced/i);
    expect(cp.plainName('T7')).toMatch(/full context/i);
    for (const t of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']) expect(cp.plainName(t).length).toBeGreaterThan(3);
    expect(cp.labels.bn).toBeUndefined();
    // The small T-code rides beside the plain name, not as the main label.
    expect(policy).toContain('cp-tcode');
  });

  it('advanced sections are collapsed details by default; mode stays visible', () => {
    expect(policy).toContain('data-cp-acc');
    for (const id of ['task', 'rules', 'builder', 'exclusions', 'presets', 'recent']) {
      expect(policy, id).toMatch(new RegExp(`accSection\\('${id}'`));
    }
    // Mode (the main choice) is a plain always-visible section, rendered before Advanced.
    const render = policy.slice(policy.indexOf('function render()'));
    expect(render.indexOf("section('mode'")).toBeGreaterThan(-1);
    expect(render.indexOf("section('mode'")).toBeLessThan(render.indexOf("accSection('rules'"));
    // Open state survives the full repaint (toggle is recorded, not reset).
    expect(policy).toContain('openSecs');
    expect(policy).toMatch(/addEventListener\('toggle'/);
  });

  it('an unsaved JSON draft forces the builder accordion open (Save never hidden)', async () => {
    const windowStub: any = {
      __features: ['contextPolicy'],
      __runtime: {
        action: async (a: string) => (a === 'policy.get'
          ? { settings: { policy_mode: 'auto' }, rules: { rules: [] }, registry: [], fields: [], proposals: [], events: [] }
          : {}),
      },
    };
    loadModule('tools/agent-html-src/59-context-policy.js', {
      window: windowStub,
      document: { documentElement: { lang: 'en' }, activeElement: null, addEventListener: () => {} },
      navigator: { language: 'en' },
    });
    const cp = windowStub.__contextPolicies;
    const handlers: Record<string, (ev: any) => void> = {};
    const host: any = {
      isConnected: true, innerHTML: '', scrollTop: 0,
      addEventListener: (k: string, fn: any) => { handlers[k] = fn; },
      contains: () => false, querySelectorAll: () => [],
    };
    cp.mount(host);
    await new Promise((r) => setTimeout(r, 0));
    // No unsaved work yet: the builder section starts collapsed.
    expect(cp.render()).toMatch(/data-cp-acc="builder">/);
    // Type into the advanced JSON editor (unsaved draft), then repaint as a
    // chat switch / refresh would: the section must come back open.
    handlers.input({ target: { dataset: { cpIn: 'json' }, value: '{"rules":[]} ', closest: () => null } });
    expect(cp.render()).toMatch(/data-cp-acc="builder" open>/);
    // A validation result (jsonCheck) is unsaved work too: it must be part
    // of the same force-open condition.
    const builderLine = policy.split('\n').find((l) => l.includes("accSection('builder'")) || '';
    expect(builderLine).toContain('jsonText != null');
    expect(builderLine).toContain('jsonCheck');
  });

  it('every existing control is still reachable in the source', () => {
    for (const ctl of [
      'data-cp="mode"', 'data-cp-in="pin"', 'data-cp="pin"', 'data-cp="unpin"',
      'data-cp="use"', 'data-cp="rule-edit"', 'data-cp="rule-del"', 'data-cp="approve"', 'data-cp="reject"',
      'data-cp="b-add"', 'data-cp="b-validate"', 'data-cp="b-add-rule"', 'data-cp="b-preview"',
      'data-cp-in="json"', 'data-cp="json-validate"', 'data-cp="json-save"',
      'data-cp-in="ex"', 'data-cp="rules-save"', 'data-cp="rules-revert"', 'data-cp-drag',
    ]) expect(policy, ctl).toContain(ctl);
  });
});

describe('Swarm settings sheet: plain English + Advanced collapsed', () => {
  const swarm = src('17-subagent-swarm.js');

  it('advanced sections render as collapsed details with plain titles', () => {
    expect(swarm).toContain('sw-acc');
    for (const title of ['Who can talk to whom', 'Ways agents coordinate', 'Group decisions', 'Tidy old coordination notes']) {
      expect(swarm, title).toContain(title);
    }
    // Jargon stays findable in parentheses, not as the headline.
    expect(swarm).toMatch(/Who can talk to whom \(topology\)/);
    expect(swarm).toMatch(/Ways agents coordinate \(patterns\)/);
  });

  it('every existing control is still reachable in the source', () => {
    for (const slot of [
      'swarm-preset', 'swarm-preset-apply', 'swarm-preset-save', 'swarm-preset-delete',
      'swarm-topologies', 'swarm-patterns-edit', 'swarm-patterns-reset', 'swarm-edges',
      'edge-add', 'swarm-settings-save', 'app-commsPaused', 'app-peerRateLimitPerMin',
    ]) expect(swarm, slot).toContain(slot);
    for (const key of ['whoCanBroadcast', 'whoCanSpawn', 'blackboardWriters', 'consensusRule', 'quorumPercent', 'auctionPolicy', 'electionMethod', 'maxRounds', 'wakeIdle', 'compact']) {
      expect(swarm, key).toContain(key);
    }
    // A validation error inside a collapsed section opens it before focusing.
    expect(swarm).toMatch(/closest\('details'\)/);
  });
});

describe('Settings: default vs Advanced, honest English-only note', () => {
  const agent = read('www/agent.html');
  it('General keeps theme/sending/voice visible and folds engine/log/shortcuts into Advanced', () => {
    const general = agent.slice(agent.indexOf('const generalSection'), agent.indexOf('const sections = {'));
    expect(general).toContain("'Theme'");
    expect(general).toContain('Voice typing language');
    expect(general).toMatch(/details', \{ class: 'advanced'/);
    expect(general.indexOf("'advanced'")).toBeLessThan(general.indexOf('Agent engine'));
    expect(general).toContain('The app interface is in English.');
  });
});

describe('Agent prominence: first tab, first launch', () => {
  const tabOrder = (file: string) => {
    const m = read(file).match(/const TABS = \[([\s\S]*?)\];/);
    return [...(m?.[1].matchAll(/id: '(\w+)'/g) || [])].map((x) => x[1]);
  };
  it('host and nav agree, Agent first, all five tabs kept', () => {
    expect(tabOrder('www/shell/host.js')).toEqual(['agent', 'home', 'academic', 'calendar', 'more']);
    expect(tabOrder('www/shell/nav.js')).toEqual(tabOrder('www/shell/host.js'));
  });
  it('first launch opens Agent; deep links still win', () => {
    const host = read('www/shell/host.js');
    expect(host).toContain("let first = 'agent';");
    expect(host).toContain("q.get('go') || q.get('tab')");
  });
  it('Home and Agent are both preloaded (Agent first must not cold-load Home)', () => {
    const host = read('www/shell/host.js');
    const m = host.match(/const PRELOAD = \[([^\]]*)\];/);
    expect(m).toBeTruthy();
    expect(m![1]).toContain("'home'");
    expect(m![1]).toContain("'agent'");
  });
});

describe('corrupt_quarantined notice becomes a plain-English toast', () => {
  it('a module listens for the event and toasts the engine message once', () => {
    expect(existsSync(path.join(root, 'tools/agent-html-src/73-state-notices.js'))).toBe(true);
    const mod = src('73-state-notices.js');
    expect(mod).toContain('state.corrupt_quarantined');
    expect(mod).toMatch(/toast\(/);
    expect(mod).toContain('_onEvent');
    // Shipped in agent.html through build.py, with its install line.
    const agent = read('www/agent.html');
    expect(agent).toContain('@@BEGIN js:73-state-notices');
    expect(agent).toContain('StateNotices.install(app);');
  });
});

describe('generated agent.html parity for the edited modules', () => {
  it('agent.html carries the new policy/appearance source, no Bengali policy labels', () => {
    const agent = read('www/agent.html');
    expect(agent).toContain('cp-tcode');
    expect(agent).toContain('data-cp-acc');
    expect(agent).not.toContain('Context Policies খুলুন');
  });
});
