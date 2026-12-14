import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import '../examples/profit-mini-app/profit-storage.js';

const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');
const profit = read('www/profit.html');
const profitExample = read('examples/profit-mini-app/index.html');
const profitPages: Record<string, string> = { 'www/profit.html': profit, 'examples/profit-mini-app/index.html': profitExample };
const PS = (globalThis as any).ProFitStorage;

// ---------------------------------------------------------------- B1: ProFit XSS
describe('B1 profit.html stored XSS', () => {
  for (const [pageName, page] of Object.entries(profitPages)) {
  it(`${pageName}: esc() escapes HTML and attribute breakouts`, () => {
    const m = page.match(/const esc = [^\n]+/);
    expect(m, 'esc helper exists').toBeTruthy();
    const esc = vm.runInNewContext(`${m![0]}; esc`);
    expect(esc('<img src=x onerror=alert(1)>')).toBe('&lt;img src=x onerror=alert(1)&gt;');
    expect(esc('"><svg onload=x>')).toBe('&quot;&gt;&lt;svg onload=x&gt;');
    expect(esc("a & b's")).toBe('a &amp; b&#39;s');
    expect(esc(null)).toBe('');
    expect(esc(42)).toBe('42');
  });

  it(`${pageName}: safeColor() only allows hex colors`, () => {
    const m = page.match(/const safeColor = [^\n]+/);
    expect(m, 'safeColor helper exists').toBeTruthy();
    const safeColor = vm.runInNewContext(`${m![0]}; safeColor`);
    expect(safeColor('#3b82f6')).toBe('#3b82f6');
    expect(safeColor('#abc')).toBe('#abc');
    expect(safeColor('red; } </style><script>alert(1)</script>')).toBe('#64748b');
    expect(safeColor('url(javascript:alert(1))')).toBe('#64748b');
    expect(safeColor(undefined)).toBe('#64748b');
  });

  it(`${pageName}: no user-data field reaches innerHTML unescaped`, () => {
    for (const raw of ['${g.name}', '${h.name}', '${d.name}', 'background:${g.color}', '${tgt}', '${cnt}', '${valMin}', '${valIdeal}', 'value="${v}"']) {
      expect(page, `raw interpolation ${raw}`).not.toContain(raw);
    }
    expect(page).toContain('esc(g.name)');
    expect(page).toContain('esc(h.name)');
    expect(page).toContain('safeColor(g.color)');
    expect(page).toContain('esc(d.name)');
  });

  it(`${pageName}: ships a strict page CSP (no CDN, no https connect, no objects)`, () => {
    const csp = page.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
    expect(csp, 'CSP meta exists').toBeTruthy();
    expect(csp![1]).toContain("object-src 'none'");
    expect(csp![1]).toContain("base-uri 'none'");
    expect(csp![1]).toContain("connect-src 'self'");
    expect(csp![1]).not.toContain('cdn.jsdelivr');
    expect(csp![1]).not.toContain('https:');
  });

  }

  it('backup import is schema-sanitized before it is stored (both copies)', () => {
    expect(typeof PS.sanitizeDocument).toBe('function');
    const dirty = JSON.parse(`{
      "groups": [{"id":"g1","name":"<svg onload=alert(1)>","color":"red}</style><script>x</script>","evil":1},
                 {"id":"g2","name":123,"color":"#10b981"}],
      "habits": [{"id":"h1","groupId":"g1","name":"<img onerror=x>","type":"check;alert(1)","target":"<b>9</b>",
                  "minTarget":"x","freq":{"weekDays":[0,9,"x"],"monthDays":[1,40]},"growth":{"enabled":"yes","freq":"x","step":"y","unit":"<i>"}}],
      "logs": {"h1_2026-01-01": {"val":"<img onerror=x>","note":"<script>x</script>","ts":"now"},
               "__proto__": {"polluted": true},
               "h1_2026-01-02": {"val":"skip","note":"ok","ts":123}}
    }`);
    const clean = PS.sanitizeDocument(dirty);
    expect(clean).toBeTruthy();
    expect(clean.groups[0].color).toBe('#64748b');
    expect(clean.groups[0].evil).toBeUndefined();
    expect(clean.groups[1].name).toBe('123');
    expect(clean.habits[0].type).toBe('check');
    expect(typeof clean.habits[0].target).toBe('number');
    expect(clean.habits[0].freq.weekDays).toEqual([0]);
    expect(clean.habits[0].freq.monthDays).toEqual([1]);
    expect(clean.logs['h1_2026-01-01'].val).not.toContain('<');
    expect(clean.logs['h1_2026-01-02'].val).toBe('skip');
    expect(({} as any).polluted).toBeUndefined();
    expect(PS.sanitizeDocument(null)).toBeNull();
    expect(PS.sanitizeDocument({ groups: 'x' })).toBeNull();
    // The import path in both page copies actually uses it.
    for (const [pageName, page] of Object.entries(profitPages)) {
      expect(page, pageName).toContain('sanitizeDocument');
    }
  });
});

// ---------------------------------------------------------------- B3: back button
describe('B3 hardware back button', () => {
  it('both dispatch sites bubble so window listeners receive the event', () => {
    for (const file of ['www/shell/host.js', 'www/shell/runtime.js']) {
      const src = read(file);
      expect(src, file).toMatch(/CustomEvent\('myapp:back',\s*\{\s*cancelable:\s*true,\s*bubbles:\s*true\s*\}\)/);
    }
  });

  // A small honest fake DOM: querySelectorAll really matches the selector
  // against classes/attributes/ancestors, visibility is whatever the test
  // says, and events really capture/bubble through document/window with
  // stopPropagation/stopImmediatePropagation/preventDefault — so the real
  // Escape handlers extracted from browser.html / browser-features.js below
  // interact with controls.js exactly as they do in the page. The previous
  // stub returned the overlay for any selector and always reported it
  // visible, so it passed even when nothing had closed.
  type FakeNode = any;
  class FakeEvent {
    type: string; key?: string; bubbles: boolean; cancelable: boolean;
    defaultPrevented = false; target: any = null; currentTarget: any = null;
    _stop = false; _stopImmediate = false;
    constructor(type: string, init: any = {}) {
      this.type = type; Object.assign(this, init);
      this.bubbles = !!init.bubbles; this.cancelable = !!init.cancelable;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this._stop = true; }
    stopImmediatePropagation() { this._stop = true; this._stopImmediate = true; }
  }
  const matchesPart = (node: FakeNode, part: string): boolean => {
    const nots = [...part.matchAll(/:not\(([^)]+)\)/g)].map((m) => m[1]);
    const bare = part.replace(/:not\([^)]+\)/g, '');
    const tag = bare.match(/^[a-zA-Z][\w-]*/)?.[0];
    if (tag && node.tagName !== tag.toUpperCase()) return false;
    const id = bare.match(/#([\w-]+)/)?.[1];
    if (id && node.id !== id) return false;
    for (const cls of bare.matchAll(/\.([\w-]+)/g)) if (!node.classes.has(cls[1])) return false;
    for (const attr of bare.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      if (!node.attrs.has(attr[1])) return false;
      if (attr[2] !== undefined && node.attrs.get(attr[1]) !== attr[2]) return false;
    }
    return !nots.some((n) => matchesPart(node, n));
  };
  const matchesComplex = (node: FakeNode, complex: string): boolean => {
    const tokens = complex.replace(/\s*>\s*/g, ' > ').trim().split(/\s+/);
    const parts: string[] = []; const combinators: string[] = [];
    for (const t of tokens) {
      if (t === '>') combinators.push('>');
      else { if (parts.length > combinators.length) combinators.push(' '); parts.push(t); }
    }
    let cur: FakeNode = node;
    if (!matchesPart(cur, parts[parts.length - 1])) return false;
    for (let i = parts.length - 2; i >= 0; i--) {
      if (combinators[i] === '>') {
        cur = cur.parent;
        if (!cur || !matchesPart(cur, parts[i])) return false;
      } else {
        let anc = cur.parent;
        while (anc && !matchesPart(anc, parts[i])) anc = anc.parent;
        if (!anc) return false;
        cur = anc;
      }
    }
    return true;
  };
  const matchesSelector = (node: FakeNode, selector: string): boolean =>
    selector.split(',').some((part) => matchesComplex(node, part.trim()));
  const descendants = (node: FakeNode): FakeNode[] =>
    node.children.flatMap((c: FakeNode) => [c, ...descendants(c)]);

  const makeNode = (opts: {
    tag?: string; id?: string; classes?: string[]; attrs?: Record<string, string>;
    z?: number; visible?: boolean | (() => boolean); opacity?: string;
    children?: FakeNode[]; parent?: FakeNode; onEscape?: () => void; hidden?: boolean;
  } = {}): FakeNode => {
    const node: FakeNode = {
      tagName: (opts.tag ?? 'div').toUpperCase(),
      nodeType: 1,
      id: opts.id ?? '',
      classes: new Set(opts.classes ?? []),
      attrs: new Map(Object.entries(opts.attrs ?? {})),
      children: opts.children ?? [],
      parent: opts.parent ?? null,
      hidden: !!opts.hidden,
      style: {}, dataset: {},
      clicks: 0,
      _z: opts.z ?? 0,
      _visible: opts.visible,
      _opacity: opts.opacity ?? '1',
      _onEscape: opts.onEscape,
      _listeners: {} as Record<string, { fn: Function; capture: boolean }[]>,
    };
    node.classList = {
      contains: (c: string) => node.classes.has(c),
      remove: (...cs: string[]) => cs.forEach((c) => node.classes.delete(c)),
      add: (...cs: string[]) => cs.forEach((c) => node.classes.add(c)),
      toggle: (c: string, force?: boolean) => {
        const on = force ?? !node.classes.has(c);
        if (on) node.classes.add(c); else node.classes.delete(c);
        return on;
      },
    };
    node.hasAttribute = (a: string) => node.attrs.has(a);
    node.getAttribute = (a: string) => (node.attrs.has(a) ? node.attrs.get(a) : null);
    node.setAttribute = (a: string, v: string) => node.attrs.set(a, String(v));
    node.removeAttribute = (a: string) => node.attrs.delete(a);
    node.isVisible = () => (typeof node._visible === 'function' ? node._visible() : node._visible ?? (node.classes.has('open') || node.classes.has('on')));
    node.getClientRects = () => (node.isVisible() ? [{}] : []);
    node.querySelector = (sel: string) => descendants(node).find((c: FakeNode) => matchesSelector(c, sel)) ?? null;
    node.querySelectorAll = (sel: string) => descendants(node).filter((c: FakeNode) => matchesSelector(c, sel));
    node.closest = (sel: string) => {
      for (let n = node; n; n = n.parent) if (n.classes && matchesSelector(n, sel)) return n;
      return null;
    };
    node.contains = (other: FakeNode) => other === node || descendants(node).includes(other);
    node.focus = () => {};
    // Real DOM semantics: isConnected follows the ancestor chain to the
    // document, and remove() detaches the subtree (its internal parent
    // links — and therefore closest() — survive, exactly as in a browser).
    Object.defineProperty(node, 'isConnected', {
      get: () => {
        for (let n = node; n; n = n.parent) if (n.tagName === '#DOCUMENT' || n.tagName === '#WINDOW') return true;
        return false;
      },
    });
    node.remove = () => {
      node._removed = true;
      if (node.parent) {
        node.parent.children = node.parent.children.filter((c: FakeNode) => c !== node);
        node.parent = null;
      }
    };
    node.appendChild = (c: FakeNode) => { c.parent = node; node.children.push(c); return c; };
    node.append = (...cs: FakeNode[]) => cs.forEach((c) => node.appendChild(c));
    node.click = () => { node.clicks += 1; node._onClick?.(); };
    node.addEventListener = (type: string, fn: Function, opts2?: any) => {
      (node._listeners[type] ??= []).push({ fn, capture: opts2 === true || !!opts2?.capture });
    };
    node.removeEventListener = (type: string, fn: Function, opts2?: any) => {
      const capture = opts2 === true || !!opts2?.capture;
      node._listeners[type] = (node._listeners[type] ?? []).filter((l: any) => l.fn !== fn || l.capture !== capture);
    };
    node.dispatchEvent = (event: any) => {
      event.target = node;
      const ancestors: FakeNode[] = [];
      for (let n = node.parent; n; n = n.parent) ancestors.push(n);
      const fire = (host: FakeNode, phase: 'capture' | 'target' | 'bubble') => {
        for (const l of [...(host._listeners?.[event.type] ?? [])]) {
          if (event._stopImmediate) break;
          if (phase === 'capture' && !l.capture) continue;
          if (phase === 'bubble' && l.capture) continue;
          event.currentTarget = host;
          l.fn(event);
        }
        if (phase === 'target' && event.key === 'Escape' && !event._stopImmediate) node._onEscape?.(event);
      };
      // Capture: outermost ancestor (window/document stubs sit in the chain) down to the parent.
      for (const anc of [...ancestors].reverse()) { if (event._stop) break; fire(anc, 'capture'); }
      if (!event._stop) fire(node, 'target');
      if (event.bubbles) for (const anc of ancestors) { if (event._stop) break; fire(anc, 'bubble'); }
      return !event.defaultPrevented;
    };
    for (const child of node.children) child.parent = node;
    return node;
  };

  const loadControls = (nodes: FakeNode[], bodyClasses: string[] = []) => {
    const src = read('www/shell/controls.js');
    const body = makeNode({ tag: 'body', classes: bodyClasses, visible: true });
    const all = () => {
      const seen = new Set<FakeNode>();
      for (const n of nodes) for (const x of [n, ...descendants(n)]) seen.add(x);
      // document.querySelectorAll never sees a detached subtree.
      return [...seen].filter((n) => n.isConnected);
    };
    const documentStub: any = makeNode({ tag: '#document', visible: true });
    const windowStub: any = makeNode({ tag: '#window', visible: true });
    documentStub.parent = windowStub;
    body.parent = documentStub;
    for (const n of nodes) if (!n.parent) n.parent = body;
    Object.assign(documentStub, {
      readyState: 'complete',
      documentElement: { dataset: {}, clientWidth: 400, classList: { add() {}, remove() {} } },
      body,
      activeElement: body,
      querySelectorAll: (sel: string) => all().filter((o) => matchesSelector(o, sel)),
      querySelector: (sel: string) => all().find((o) => matchesSelector(o, sel)) ?? null,
      getElementById: (id: string) => all().find((o) => o.id === id) ?? null,
      createElement: (tag: string) => makeNode({ tag }),
    });
    windowStub.window = windowStub;
    windowStub.matchMedia = () => ({ matches: false, addEventListener() {} });
    windowStub.visualViewport = null;
    const sandbox: any = {
      window: windowStub,
      document: documentStub,
      HTMLSelectElement: function () {},
      MutationObserver: class { observe() {} disconnect() {} },
      getComputedStyle: (node: FakeNode) => ({
        display: 'flex', visibility: 'visible', opacity: node?._opacity ?? '1',
        zIndex: String(node?._z ?? 0),
      }),
      KeyboardEvent: FakeEvent,
      Event: FakeEvent,
      CSS: { escape: (s: string) => s },
      requestAnimationFrame: (fn: Function) => fn(),
      setTimeout, clearTimeout, console,
    };
    sandbox.HTMLSelectElement.prototype = {};
    vm.runInNewContext(src, sandbox);
    expect((windowStub._listeners['myapp:back'] ?? []).length).toBeGreaterThan(0);
    return {
      body,
      document: documentStub,
      window: windowStub,
      pressBack: () => {
        const event = new FakeEvent('myapp:back', { bubbles: true, cancelable: true });
        documentStub.dispatchEvent(event);
        return event.defaultPrevented;
      },
    };
  };

  // ---- real browser page handlers, extracted verbatim and wired as in the page ----
  const browserPage = read('www/browser.html');
  const browserFeatures = read('www/browser-features.js');
  const lineWith = (src: string, needle: string) => {
    const line = src.split('\n').find((l) => l.includes(needle));
    expect(line, `handler line containing ${needle}`).toBeTruthy();
    return line!.trim();
  };
  const sliceBetween = (src: string, from: string, to: string) => {
    const a = src.indexOf(from); const b = src.indexOf(to, a);
    expect(a, `slice start ${from}`).toBeGreaterThanOrEqual(0);
    expect(b, `slice end ${to}`).toBeGreaterThan(a);
    return src.slice(a, b);
  };

  // A browser.html page combo: wrap/dock (inert targets), wv page (z55),
  // tabs/settings sheets (z60), kmenu (z101 over scrim z100), a features
  // .layer dialog (z90) and the tour (z130), with the real Escape handlers
  // from both scripts registered in page order (features capture handlers
  // first, then the base page's bubble handlers).
  const makeBrowserCombo = () => {
    const wrap = makeNode({ classes: ['wrap'], visible: true });
    const dock = makeNode({ id: 'dock', visible: true });
    const wv = makeNode({ tag: 'section', id: 'wv', classes: ['sheet', 'wv'], z: 55 });
    const tabClose = makeNode({ tag: 'button', classes: ['x'], attrs: { 'data-close': '7', 'aria-label': 'Close Tab' } });
    const tabsSheet = makeNode({ tag: 'section', id: 'tabsSheet', classes: ['sheet'], z: 60, children: [tabClose] });
    const setDetail = makeNode({ id: 'setDetail', hidden: true, visible: false });
    const settingsSheet = makeNode({ tag: 'section', id: 'settingsSheet', classes: ['sheet'], z: 60, children: [setDetail] });
    const scrim = makeNode({ id: 'scrim', classes: ['scrim'], z: 100 });
    const kmenu = makeNode({ id: 'kmenu', classes: ['kmenu'], z: 101, attrs: { role: 'menu' } });
    const panel = makeNode({ classes: ['panel'], attrs: { role: 'dialog', 'aria-modal': 'true' } });
    const layerEl = makeNode({ classes: ['layer'], z: 90, children: [panel] });
    const layerHost = makeNode({ children: [layerEl], visible: true });
    const tour = makeNode({ id: 'tour', classes: ['tour'], z: 130, attrs: { role: 'dialog', 'aria-modal': 'true' } });
    const b2setBack = makeNode({ tag: 'button', attrs: { 'data-back': '', 'aria-label': 'Back' } });
    const b2set = makeNode({ tag: 'section', id: 'b2set', classes: ['sheet', 'b2sheet'], z: 60, children: [b2setBack] });
    const nodes = [wrap, dock, wv, tabsSheet, settingsSheet, scrim, kmenu, layerHost, tour, b2set];
    const ctl = loadControls(nodes);
    const { document: documentStub, window: windowStub } = ctl;
    const $ = (id: string) => documentStub.getElementById(id);

    // browser-features.js: inert-counted openSheet/closeSheet, verbatim.
    const featuresSheets = vm.runInNewContext(
      `${sliceBetween(browserFeatures, 'let inertCount = 0;', 'function makeSheet')}; ({ openSheet, closeSheet, inertCount: () => inertCount, inertTargets })`,
      { $, document: documentStub, setTimeout, window: windowStub },
    );

    // browser.html base script: its own openSheet/closeSheet/menu, verbatim.
    // Its kmenu is the pre-strip node (features clones/replaces the real one),
    // so the base menu branch never sees the live menu open.
    const baseKmenu = makeNode({ classes: ['kmenu'] });
    const base = vm.runInNewContext(
      `${lineWith(browserPage, 'const openSheet =')}\n${lineWith(browserPage, 'const closeSheet =')}\n${lineWith(browserPage, 'const menu = (on)')}; ({ openSheet, closeSheet, menu })`,
      { $, kmenu: baseKmenu, scrim, window: windowStub },
    );
    const showMain = () => { setDetail.hidden = true; };
    const wvClose = () => { wv.classes.delete('open'); wv.attrs.set('aria-hidden', 'true'); };

    const register = {
      // features .layer dialog Escape (capture, on document), verbatim.
      layer: () => vm.runInNewContext(
        `${lineWith(browserFeatures, 'const close = () => { el.classList.remove')}\n${lineWith(browserFeatures, 'const onKey =')}\n${lineWith(browserFeatures, "document.addEventListener('keydown', onKey, true)")}`,
        { document: documentStub, el: layerEl, prev: null, Event: FakeEvent, setTimeout },
      ),
      // features b2sheet Escape (capture): sub-page first, then the sheet.
      b2sheet: (setPage: string | null) => {
        const ctx: any = {
          document: documentStub, layerHost, $,
          openSheets: () => [b2set].filter((s) => s.classes.has('open')),
          closeSheet: featuresSheets.closeSheet,
          setPage, bmFolder: null, renderBm: () => {},
          renderSettings: () => { ctx.renders = (ctx.renders ?? 0) + 1; },
        };
        vm.runInNewContext(
          sliceBetween(browserFeatures, "document.addEventListener('keydown', (e) => {\n  if (e.key !== 'Escape' || layerHost", '\n/* ---------------- engine logos'),
          ctx,
        );
        return ctx;
      },
      // features kmenu Escape (capture) + its menu(), verbatim.
      kmenu: () => {
        const menu = vm.runInNewContext(lineWith(browserFeatures, 'const menu = (on)') + '; menu', { kmenu, scrim, setTimeout });
        vm.runInNewContext(lineWith(browserFeatures, "kmenu.classList.contains('open')) { e.stopImmediatePropagation()"), { document: documentStub, kmenu, menu });
      },
      // features tour Escape (capture) + tourEnd(), verbatim.
      tour: () => vm.runInNewContext(
        `${lineWith(browserFeatures, 'function tourEnd()')}\n${lineWith(browserFeatures, "tour.classList.contains('on')) return")}`,
        { document: documentStub, tour, sset: () => {}, inertCount: 0, inertTargets: featuresSheets.inertTargets, tprev: null },
      ),
      // browser.html base tabs/settings Escape (bubble), verbatim.
      baseSheets: () => vm.runInNewContext(
        lineWith(browserPage, "document.addEventListener('keydown'"),
        { document: documentStub, kmenu: baseKmenu, menu: base.menu, $, showMain, closeSheet: base.closeSheet },
      ),
      // browser.html wv Escape (bubble), verbatim.
      wv: () => vm.runInNewContext(
        lineWith(browserPage, "Escape' && wv.classList.contains('open')"),
        { document: documentStub, wv, close: wvClose },
      ),
    };
    return {
      ...ctl, wrap, dock, wv, tabClose, tabsSheet, setDetail, settingsSheet,
      scrim, kmenu, panel, layerEl, layerHost, tour, b2set, featuresSheets, base, register,
    };
  };

  it('closes the top open dialog/sheet on back and consumes the press', () => {
    const overlay = makeNode({ classes: ['modal-overlay', 'open'], z: 9999 });
    const { pressBack } = loadControls([overlay]);
    expect(pressBack()).toBe(true);
    expect(overlay.classes.has('open')).toBe(false);
    expect(overlay.isVisible()).toBe(false);
    // A second press now navigates instead of being trapped.
    expect(pressBack()).toBe(false);
  });

  it('a visible sheet without an open state never traps back', () => {
    // e.g. a .sheet that stays rendered/visible with no .open, no body
    // sheet-open class and aria-hidden unset: not an open layer.
    const sheet = makeNode({ tag: 'section', classes: ['sheet'], visible: true, z: 60 });
    const { pressBack } = loadControls([sheet]);
    expect(pressBack()).toBe(false);
    expect(pressBack()).toBe(false);
  });

  it('a visible aria-modal dialog without an open state never traps back', () => {
    const host = makeNode({
      classes: ['host'], visible: true, z: 40,
      attrs: { role: 'dialog', 'aria-modal': 'true' },
    });
    const { pressBack } = loadControls([host]);
    expect(pressBack()).toBe(false);
    expect(pressBack()).toBe(false);
  });

  it('fallback removing the open state consumes the press even while still visible', () => {
    // The layer is animating out (still rendered/visible synchronously) but
    // its open state is gone: the press closed it, so it must not also
    // navigate. The next press navigates instead of being trapped.
    const overlay = makeNode({ classes: ['modal-overlay', 'open'], visible: true, z: 10 });
    const { pressBack } = loadControls([overlay]);
    expect(pressBack()).toBe(true);
    expect(overlay.classes.has('open')).toBe(false);
    expect(pressBack()).toBe(false);
  });

  it('home sheet opened via body class closes and consumes one press', () => {
    const sheet = makeNode({
      tag: 'section', classes: ['sheet'], z: 41,
      visible: () => bodyRef.classes.has('sheet-open'),
    });
    const { pressBack, body } = loadControls([sheet], ['sheet-open']);
    const bodyRef = body;
    expect(pressBack()).toBe(true);
    expect(body.classes.has('sheet-open')).toBe(false);
    expect(pressBack()).toBe(false);
  });

  it('wv page under the tabs sheet: one back closes only the tabs sheet, inert released', () => {
    const c = makeBrowserCombo();
    c.register.baseSheets();
    c.register.wv();
    c.wv.classes.add('open'); c.wv.attrs.delete('aria-hidden');
    c.featuresSheets.openSheet('tabsSheet'); // inertCount 1, wrap/dock inert
    expect(c.wrap.attrs.has('inert')).toBe(true);
    expect(c.pressBack()).toBe(true);
    expect(c.tabsSheet.classes.has('open')).toBe(false);
    expect(c.wv.classes.has('open')).toBe(true); // not also closed by the wv handler
    expect(c.featuresSheets.inertCount()).toBe(0);
    expect(c.wrap.attrs.has('inert')).toBe(false);
    expect(c.dock.attrs.has('inert')).toBe(false);
    expect(c.tabClose.clicks).toBe(0);
    // Next press closes the wv page, the one after navigates.
    expect(c.pressBack()).toBe(true);
    expect(c.wv.classes.has('open')).toBe(false);
    expect(c.pressBack()).toBe(false);
  });

  it('kmenu over a sheet: one back closes only the menu, sheet and inert untouched', () => {
    const c = makeBrowserCombo();
    c.register.kmenu();
    c.register.baseSheets();
    c.register.wv();
    c.featuresSheets.openSheet('tabsSheet');
    c.kmenu.classes.add('open'); c.scrim.classes.add('open');
    expect(c.pressBack()).toBe(true);
    expect(c.kmenu.classes.has('open')).toBe(false);
    expect(c.scrim.classes.has('open')).toBe(false);
    expect(c.tabsSheet.classes.has('open')).toBe(true); // not force-hidden under the menu
    expect(c.featuresSheets.inertCount()).toBe(1);
    expect(c.wrap.attrs.has('inert')).toBe(true);
    expect(c.tabClose.clicks).toBe(0);
  });

  it('layer dialog over a sheet: one back closes only the dialog, sheet and inert untouched', () => {
    const c = makeBrowserCombo();
    c.register.layer();
    c.register.b2sheet(null);
    c.register.baseSheets();
    c.featuresSheets.openSheet('tabsSheet');
    c.layerEl.classes.add('open');
    expect(c.pressBack()).toBe(true);
    expect(c.layerEl.classes.has('open')).toBe(false);
    expect(c.tabsSheet.classes.has('open')).toBe(true);
    expect(c.featuresSheets.inertCount()).toBe(1);
    expect(c.wrap.attrs.has('inert')).toBe(true);
  });

  it('b2set sub-page: back returns to the settings main page, sheet stays open', () => {
    const c = makeBrowserCombo();
    const ctx = c.register.b2sheet('privacy');
    c.featuresSheets.openSheet('b2set');
    expect(c.pressBack()).toBe(true);
    expect(ctx.setPage).toBeNull();
    expect(ctx.renders).toBe(1);
    expect(c.b2set.classes.has('open')).toBe(true); // not force-hidden on the same press
    expect(c.featuresSheets.inertCount()).toBe(1);
    // Next press closes the sheet itself and releases inert.
    expect(c.pressBack()).toBe(true);
    expect(c.b2set.classes.has('open')).toBe(false);
    expect(c.featuresSheets.inertCount()).toBe(0);
    expect(c.wrap.attrs.has('inert')).toBe(false);
  });

  it('kmenu alone: back closes the menu instead of navigating', () => {
    const c = makeBrowserCombo();
    c.register.kmenu();
    c.register.baseSheets();
    c.kmenu.classes.add('open'); c.scrim.classes.add('open');
    expect(c.pressBack()).toBe(true);
    expect(c.kmenu.classes.has('open')).toBe(false);
    expect(c.scrim.classes.has('open')).toBe(false);
    expect(c.pressBack()).toBe(false);
  });

  it('tour alone: back ends the tour and releases inert instead of navigating', () => {
    const c = makeBrowserCombo();
    c.register.tour();
    c.tour.classes.add('on');
    c.wrap.attrs.set('inert', ''); c.dock.attrs.set('inert', '');
    expect(c.pressBack()).toBe(true);
    expect(c.tour.classes.has('on')).toBe(false);
    expect(c.wrap.attrs.has('inert')).toBe(false);
    expect(c.dock.attrs.has('inert')).toBe(false);
    expect(c.pressBack()).toBe(false);
  });

  it('animated sheet: back during the close transition consumes, does not also navigate', () => {
    // No page Escape handler: controls falls back to removing .open while the
    // sheet is still rendered for its transition (visible, opacity mid-way).
    const sheet = makeNode({ tag: 'section', classes: ['sheet', 'open'], z: 60, visible: true, opacity: '0.4' });
    const { pressBack } = loadControls([sheet]);
    expect(pressBack()).toBe(true);
    expect(sheet.classes.has('open')).toBe(false);
    expect(pressBack()).toBe(false);
  });

  it('animated sheet: back during the open transition (opacity still 0) still closes it', () => {
    const c = makeBrowserCombo();
    c.register.baseSheets();
    c.register.wv();
    c.featuresSheets.openSheet('tabsSheet');
    c.tabsSheet._opacity = '0'; // first frame of the open transition
    expect(c.pressBack()).toBe(true);
    expect(c.tabsSheet.classes.has('open')).toBe(false);
    expect(c.featuresSheets.inertCount()).toBe(0);
  });

  it('a valued [data-close] inside the top sheet is never clicked as the closer', () => {
    const tabClose = makeNode({ tag: 'button', classes: ['x'], attrs: { 'data-close': '3', 'aria-label': 'Close Tab' } });
    const tabsSheet = makeNode({ tag: 'section', classes: ['sheet', 'open'], z: 60, children: [tabClose] });
    const { pressBack } = loadControls([tabsSheet]);
    expect(pressBack()).toBe(true);
    expect(tabsSheet.classes.has('open')).toBe(false);
    expect(tabClose.clicks).toBe(0);
  });

  it('browser.html Escape handler itself closes only one layer per press and consumes it', () => {
    const handler = browserPage.match(/document\.addEventListener\('keydown', \(e\) => \{ if \(e\.key !== 'Escape'\)[^\n]+/);
    expect(handler, 'browser Escape handler exists').toBeTruthy();
    // Not the old form that closed menu + tabs + settings in one press.
    expect(handler![0]).not.toContain("menu(false); closeSheet('tabsSheet')");
    expect(handler![0]).toContain('else if');
    // Consuming the press stops the later wv handler closing a second layer.
    expect(handler![0]).toContain('preventDefault');
    expect(handler![0]).toContain('stopImmediatePropagation');
  });

  it('Escape closing the top dialog itself consumes the press without a closer click', () => {
    const closer = makeNode({ tag: 'button', classes: ['dialog-close'], attrs: { 'aria-label': 'Close' } });
    const overlay = makeNode({
      classes: ['modal-overlay', 'open'], z: 10, children: [closer],
      onEscape: () => overlay.classes.delete('open'),
    });
    const { pressBack } = loadControls([overlay]);
    expect(pressBack()).toBe(true);
    expect(overlay.classes.has('open')).toBe(false);
    expect(closer.clicks).toBe(0);
  });

  // Presence-wrap dialogs (reminder/store/openshelf/academic/Bluetooth):
  // .dialog-overlay > .dialog[aria-modal], and the page's Escape handler
  // closes by ov.remove() without preventDefault. The detached subtree
  // still matches closest('.dialog-overlay'), so consumption must key on
  // the candidate leaving the document, not on the wrap disappearing.
  const makePresenceDialog = () => {
    const closer = makeNode({ tag: 'button', classes: ['dialog-close'], attrs: { 'aria-label': 'Close' } });
    const dialog = makeNode({
      classes: ['dialog'], visible: true, z: 100, children: [closer],
      attrs: { role: 'dialog', 'aria-modal': 'true' },
    });
    const ov = makeNode({ classes: ['dialog-overlay'], visible: true, z: 100, children: [dialog] });
    closer._onClick = () => ov.remove();
    return { ov, dialog, closer };
  };

  it('presence-wrap dialog: Escape handler removing the overlay consumes one press', () => {
    const { ov, dialog, closer } = makePresenceDialog();
    const { pressBack, document: doc } = loadControls([ov]);
    // The pages' own handler: close() is ov.remove(), no preventDefault.
    doc.addEventListener('keydown', (e: any) => { if (e.key === 'Escape') ov.remove(); });
    expect(dialog.isConnected).toBe(true);
    expect(pressBack()).toBe(true); // closes the dialog, does not also navigate
    expect(ov.isConnected).toBe(false);
    expect(dialog.isConnected).toBe(false);
    expect(closer.clicks).toBe(0); // consumed at the Escape step, no closer click on top
    expect(pressBack()).toBe(false); // next press navigates
  });

  it('presence-wrap dialog: closer click removing the overlay consumes one press', () => {
    const { ov, dialog, closer } = makePresenceDialog();
    const { pressBack } = loadControls([ov]);
    // No page Escape handler: controls falls through to the .dialog-close
    // button, whose click removes the overlay from the document.
    expect(pressBack()).toBe(true);
    expect(closer.clicks).toBe(1);
    expect(ov.isConnected).toBe(false);
    expect(dialog.isConnected).toBe(false);
    expect(pressBack()).toBe(false);
  });
});

// ---------------------------------------------------------------- F2: file share scope
describe('F2 file-share scope', () => {
  it('FileProvider paths are narrow folders, never a whole root', () => {
    const xml = read('android/app/src/main/res/xml/file_paths.xml');
    expect(xml).not.toContain('path="."');
    expect(xml).toContain('agent/workspace');
    expect(xml).toContain('nativekit-share');
    expect(xml).toContain('Download');
    const paths = [...xml.matchAll(/path="([^"]+)"/g)].map((m) => m[1]);
    expect(paths).toEqual(['agent/workspace/', 'downloads/', 'nativekit-share/', 'Download/']);
  });

  it('FileOpener refuses files outside the shareable folders', () => {
    const java = read('android/app/src/main/java/com/myapp/suite/FileOpener.java');
    expect(java).toContain('getCanonicalFile');
    expect(java).toContain('agent/workspace');
    expect(java).not.toContain('mime = "*/*"');
  });

  it('openDownload uses a chooser and does not trust the caller MIME or content URI', () => {
    const java = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/NativeKitBrowserDataPlugin.java');
    const body = java.slice(java.indexOf('public void openDownload'));
    const method = body.slice(0, body.indexOf('\n    }') + 6);
    expect(method).toContain('createChooser');
    expect(method).not.toContain('call.getString("mime"');
    expect(method).toContain('allowedContentUri');
  });

  it('openDownload content URIs are path-allowlisted, not whole-authority', () => {
    const java = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/NativeKitBrowserDataPlugin.java');
    const region = java.slice(java.indexOf('allowedContent'), java.indexOf('public void saveFile'));
    // media: only MediaStore Downloads items; downloads: only DM item URIs.
    expect(region).toContain('"external"');
    expect(region).toContain('"all_downloads"');
    expect(region).toContain('"my_downloads"');
    expect(region).toContain('isNumericId'); // trailing segment must be numeric
    // The chooser title names the actual file when the provider knows it.
    expect(region).toContain('DISPLAY_NAME');
  });
});

// ---------------------------------------------------------------- F1a: raw key to JS
describe('F1a raw key/token never returns to JS', () => {
  const surfaces: Record<string, string> = {
    bridge: read('bridge/nativekit.ts'),
    definitions: read('plugins/native-agent/src/definitions.ts'),
    webPlugin: read('plugins/native-agent/src/plugin.ts'),
    kotlin: read('plugins/native-agent/android/src/main/java/com/t6x/plugins/nativeagent/NativeAgentPlugin.kt'),
    swift: read('plugins/native-agent/ios/Sources/NativeAgentPlugin/NativeAgentPlugin.swift'),
    typesTemplate: read('types/nativekit.d.ts.template'),
  };
  it('getAuthToken is gone from every JS-facing surface', () => {
    for (const [name, src] of Object.entries(surfaces)) {
      expect(src, name).not.toMatch(/getAuthToken\s*\(|"getAuthToken"/);
    }
  });
  it('refresh/exchange return status only, never apiKey or token data', () => {
    expect(surfaces.definitions).not.toContain('apiKey');
    expect(surfaces.kotlin).not.toContain('put("apiKey"');
    expect(surfaces.swift).not.toContain('"apiKey"');
    expect(surfaces.definitions).toMatch(/refreshToken\(options: \{ provider: string \}\): Promise<\{ hasKey: boolean; isOAuth: boolean \}>/);
    expect(surfaces.definitions).toMatch(/exchangeOAuthCode\(options: \{ tokenUrl: string; bodyJson: string; contentType\?: string \}\): Promise<\{ success: boolean; status\?: number \}>/);
    // The shipped .d.ts template must not promise what the bridge no longer returns.
    expect(surfaces.typesTemplate).not.toContain('apiKey');
    expect(surfaces.typesTemplate).toMatch(/refreshToken\(provider\?: NativeKitAgentProvider\): Promise<\{ hasKey: boolean; isOAuth: boolean \}>/);
    expect(surfaces.typesTemplate).toMatch(/exchangeOAuthCode\(tokenUrl: string, bodyJson: string, contentType\?: string\): Promise<\{ success: boolean; status\?: number \}>/);
  });
});

// ---------------------------------------------------------------- F3: provider/OAuth URLs
describe('F3 provider and OAuth URL policy', () => {
  it('Kotlin and Swift provider URL validators only allow http for local hosts', () => {
    const kt = read('plugins/native-agent/android/src/main/java/com/t6x/plugins/nativeagent/AgentRuntimeConfigStore.kt');
    const swift = read('plugins/native-agent/ios/Sources/NativeAgentPlugin/AgentRuntimeConfigStore.swift');
    expect(kt).toContain('isLocalHttpHost');
    expect(swift).toContain('isLocalHTTPHost');
  });
});

// ---------------------------------------------------------------- F4a: openUrl schemes
describe('F4a Android openUrl scheme allowlist', () => {
  it('native openUrl only opens https/tel/mailto/sms', () => {
    const java = read('plugins/custom-native/android/src/main/java/dev/nativekit/custom/NativeKitCustomPlugin.java');
    const body = java.slice(java.indexOf('public void openUrl'));
    const method = body.slice(0, body.indexOf('\n    }') + 6);
    expect(method).toMatch(/"https"\.equals\(scheme\)/);
    expect(method).toContain('"tel"');
    expect(method).toContain('"mailto"');
    expect(method.indexOf('equals(scheme)')).toBeLessThan(method.indexOf('ACTION_VIEW'));
  });
});
