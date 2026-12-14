/* ==========================================================================
   My App — the persistent shell.

   index.html is the only top-level page. It owns ONE bottom bar and keeps every
   main app alive in its own frame, so a tab switch is a class change: no
   navigation, no HTML/CSS/JS download, no parsing, scroll and state intact.

   Layout contract (this is what keeps sheets and dialogs above the bar):
     - every frame ends exactly where the bar begins (bottom: --mn-bar-space),
       so a fixed bottom sheet inside an app rests on the bar by construction;
     - the bar is a fixed 56px (shell/nav.css) plus the bottom system inset,
       which is remembered between launches and set before the first paint;
     - a frame of an app that draws under the status bar (Home) starts at 0,
       every other frame starts below the status bar, so the WebView itself
       never changes size when switching tabs.
   ========================================================================== */
(() => {
  'use strict';
  if (window.__MYAPP_SHELL__) return;

  const TABS = [
    { id: 'agent', label: 'Agent', icon: 'spark', href: './agent.html', files: ['agent.html'] },
    { id: 'home', label: 'Home', icon: 'home', href: './home.html', files: ['index.html', 'home.html', ''] },
    { id: 'academic', label: 'Academic', icon: 'book', href: './academic.html', files: ['academic.html'] },
    { id: 'calendar', label: 'Calendar', icon: 'calendar', href: './calendar.html', files: ['calendar.html'] },
    { id: 'more', label: 'More', icon: 'grid', href: './more.html', files: ['more.html', 'browser.html', 'Bluetooth.html', 'my-note.html', 'openshelf.html', 'reminder.html', 'store.html', 'profit.html'] },
  ];
  const ICONS = {
    home: '<path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/>',
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19v3H6.5"/>',
    spark: '<path d="M12 3.5 13.7 9l5.3 1.8-5.3 1.8L12 18l-1.7-5.4L5 10.8 10.3 9z"/><path d="M18.5 16.5l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.6"/><path d="M3.5 10h17M8 3.5v3M16 3.5v3M8 14h2.5M8 17.5h2.5M14 14h2.5"/>',
    grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="2.2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2.2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2.2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2.2"/>',
  };
  /* Edge-to-edge apps (they draw under the status bar themselves). */
  const EDGE_DEFAULT = { home: true };
  /* Preloaded in this order once the first tab is interactive. */
  const PRELOAD = ['calendar', 'home', 'agent', 'academic', 'more'];

  const root = document.documentElement;
  const tabById = (id) => TABS.find((tab) => tab.id === id) || null;
  const store = {
    get(key) { try { return window.localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { window.localStorage.setItem(key, value); } catch { /* private mode */ } },
  };

  const frames = {};          // tab id -> { id, el, win, edge, color, topColor, url, loaded }
  let active = null;
  let stage = null;
  let navEl = null;
  let topStrip = null;
  let baseStrip = null;
  const history = [];         // earlier tabs, newest last
  let appPaused = false;

  /* ------------------------------------------------------------------ *
   * Which tab owns a page
   * ------------------------------------------------------------------ */
  function fileOf(url) {
    const name = url.pathname.split('/').pop() || '';
    return name || 'index.html';
  }
  function tabForUrl(input) {
    try {
      const url = input instanceof URL ? input : new URL(String(input), window.location.href);
      if (url.origin !== window.location.origin) return null;
      const file = fileOf(url);
      const tab = TABS.find((t) => t.files.includes(file));
      return tab ? tab.id : null;
    } catch { return null; }
  }
  function tabOfWindow(win) {
    for (const id of Object.keys(frames)) {
      try { if (frames[id].el.contentWindow === win) return id; } catch { /* detached */ }
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * Visibility, as the apps see it
   * ------------------------------------------------------------------ */
  const isVisible = (id) => id === active && !appPaused;

  function defineVisibility(fr) {
    try {
      const doc = fr.win.document;
      Object.defineProperty(doc, 'hidden', { configurable: true, get: () => !isVisible(fr.id) });
      Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => (isVisible(fr.id) ? 'visible' : 'hidden') });
    } catch { /* cross-origin frame: leave it alone */ }
  }

  function notify(fr, show) {
    if (!fr || !fr.win || !fr.loaded) return;
    try {
      const win = fr.win;
      win.document.dispatchEvent(new win.Event('visibilitychange'));
      win.dispatchEvent(new win.CustomEvent(show ? 'mn:tabshow' : 'mn:tabhide'));
      if (show) { win.dispatchEvent(new win.Event('resize')); win.dispatchEvent(new win.Event('focus')); }
    } catch { /* a page that is mid-navigation */ }
  }

  /* ------------------------------------------------------------------ *
   * Insets, forwarded to every frame (the single source is this shell)
   * ------------------------------------------------------------------ */
  function px(name) {
    return root.style.getPropertyValue(name).trim();
  }

  function pushVars(fr) {
    if (!fr || !fr.win) return;
    try {
      const r = fr.win.document.documentElement;
      const set = (k, v) => r.style.setProperty(k, v);
      // The frame already ends above the bar: nothing at the bottom to reserve.
      set('--safe-area-inset-bottom', '0px');
      set('--mn-reserve', '0px');
      set('--mn-bar-h', '0px');
      set('--mn-bar-space', '0px');
      set('--mn-safe-bottom', '0px');
      set('--nav-height', '0px');
      // The frame of a normal app already starts below the status bar.
      set('--safe-area-inset-top', fr.edge ? (px('--safe-area-inset-top') || '0px') : '0px');
      set('--safe-area-inset-left', px('--safe-area-inset-left') || '0px');
      set('--safe-area-inset-right', px('--safe-area-inset-right') || '0px');
      // The keyboard covers the screen's bottom; the frame ends above the bar, so
      // it only covers what is left after the bar's own height.
      const kb = parseFloat(px('--keyboard-height')) || 0;
      const bar = barSpace();
      const over = root.classList.contains('nk-keyboard') ? Math.max(0, kb - bar) : 0;
      set('--keyboard-height', over + 'px');
      set('--keyboard-visible', over > 0 ? '1' : '0');
      r.classList.toggle('nk-keyboard', over > 0);
    } catch { /* frame mid-navigation */ }
  }
  function pushAll() { Object.keys(frames).forEach((id) => pushVars(frames[id])); }

  function barSpace() {
    const inset = parseFloat(px('--safe-area-inset-bottom')) || parseFloat(getComputedStyle(root).getPropertyValue('--safe-area-inset-bottom')) || 0;
    return 56 + inset;
  }

  /* The last real insets, kept for the next launch's first frame. */
  function rememberInsets() {
    const save = () => {
      if (root.classList.contains('nk-keyboard')) return;
      const top = px('--safe-area-inset-top');
      if (/^[1-9]\d*(\.\d+)?px$/.test(top)) store.set('mn:inset-top', top);
      const bottom = px('--safe-area-inset-bottom');
      if (/^\d+(\.\d+)?px$/.test(bottom)) store.set('mn:inset-bottom', bottom);
    };
    save();
    try {
      new MutationObserver(() => { save(); pushAll(); }).observe(root, { attributes: true, attributeFilter: ['style', 'class'] });
    } catch { /* no observer */ }
  }

  /* ------------------------------------------------------------------ *
   * Colours: bar, the strip above the frame, system bar icons
   * ------------------------------------------------------------------ */
  const TRANSPARENT = new Set(['', 'transparent', 'rgba(0, 0, 0, 0)', 'rgba(0,0,0,0)']);
  function opaque(win, el) {
    if (!el) return null;
    const v = win.getComputedStyle(el).backgroundColor;
    return v && !TRANSPARENT.has(v.replace(/\s+/g, ' ').trim()) ? v : null;
  }
  function pageColor(win) {
    const doc = win.document;
    return opaque(win, doc.body) || opaque(win, doc.documentElement)
      || win.getComputedStyle(doc.documentElement).getPropertyValue('--bg').trim() || null;
  }
  function topColor(win) {
    try {
      const doc = win.document;
      let el = doc.elementFromPoint(Math.max(1, Math.round(win.innerWidth / 2)), 1);
      while (el) {
        const c = opaque(win, el);
        if (c) return c;
        el = el.parentElement;
      }
    } catch { /* fall through */ }
    return pageColor(win);
  }
  function luminance(css) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 1; canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.fillStyle = '#060b16';
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      const ch = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
    } catch { return null; }
  }

  function paintChrome() {
    const fr = frames[active];
    if (!fr) return;
    const color = fr.color || store.get('mn:color:' + fr.id) || store.get('mn:color');
    if (color) {
      root.style.setProperty('--mn-page-color', color);
      root.style.backgroundColor = color;
      if (baseStrip) baseStrip.style.setProperty('--mn-base-color', color);
    }
    // The strip above a normal app (the status bar's band) shows the app's top colour.
    const top = fr.edge ? 'transparent' : (fr.topColor || color || 'transparent');
    if (topStrip) topStrip.style.background = top;
    // System bar icons follow what is behind them: the strip for a normal app,
    // the page itself for an edge-to-edge one. Same call on every tab.
    const behind = fr.edge ? color : (fr.topColor || color);
    const lum = behind ? luminance(behind) : null;
    if (lum != null) {
      const tone = lum > 0.45 ? 'light' : 'dark';
      root.dataset.mnTone = tone;
      try { window.NativeKitImmersive?.setBarsTone?.(tone); } catch { /* web */ }
    }
  }

  function report(win) {
    const id = tabOfWindow(win);
    const fr = id && frames[id];
    if (!fr) return;
    try {
      const color = pageColor(win);
      const top = topColor(win);
      let changed = false;
      if (color && color !== fr.color) { fr.color = color; store.set('mn:color:' + id, color); store.set('mn:color', color); changed = true; }
      if (top && top !== fr.topColor) { fr.topColor = top; changed = true; }
      if (changed && id === active) paintChrome();
    } catch { /* detached */ }
  }

  /* ------------------------------------------------------------------ *
   * Frames
   * ------------------------------------------------------------------ */
  function ensure(id, url) {
    if (frames[id]) return frames[id];
    const tab = tabById(id);
    const el = document.createElement('iframe');
    el.className = 'mn-frame';
    el.dataset.tab = id;
    el.title = tab.label;
    el.setAttribute('allow', 'fullscreen; autoplay; clipboard-read; clipboard-write; microphone; camera; geolocation');
    el.setAttribute('allowfullscreen', '');
    el.setAttribute('aria-hidden', 'true');
    const storedEdge = store.get('mn:edge:' + id);
    const edge = storedEdge == null ? !!EDGE_DEFAULT[id] : storedEdge === '1';
    el.dataset.edge = edge ? 'true' : 'false';
    const fr = { id, el, win: null, edge, color: store.get('mn:color:' + id), topColor: null, url: url || tab.href, loaded: false };
    frames[id] = fr;
    el.addEventListener('load', () => onFrameLoad(fr));
    el.src = url || tab.href;
    stage.append(el);
    return fr;
  }

  function onFrameLoad(fr) {
    let win = null;
    try { win = fr.el.contentWindow; fr.win = win; void win.location.href; } catch { return; }
    fr.loaded = true;
    fr.url = win.location.href;
    // A script in this frame sent it to another tab's page (no Navigation API):
    // show that tab and put this frame back where it was.
    try {
      const target = tabForUrl(win.location.href);
      if (target && target !== fr.id) {
        const wrong = win.location.href;
        const back = fr.lastGood || tabById(fr.id).href;
        win.location.replace(back);
        open(wrong);
        return;
      }
    } catch { /* ignore */ }
    fr.lastGood = win.location.href;
    defineVisibility(fr);
    pushVars(fr);
    report(win);
    if (fr.id === active) { paintChrome(); notify(fr, true); }
    queuePreload();
  }

  function setActiveClass(fr, on) {
    fr.el.classList.toggle('is-active', on);
    fr.el.setAttribute('aria-hidden', on ? 'false' : 'true');
    if ('inert' in fr.el) fr.el.inert = !on;
  }

  function setPill(id) {
    if (!navEl) return;
    const index = Math.max(0, TABS.findIndex((t) => t.id === id));
    navEl.style.setProperty('--mn-i', String(index));
    navEl.querySelectorAll('.mn-tab').forEach((a, i) => {
      if (i === index) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
  }

  /* Show a tab. `url` (a deep link, an app opening a page) navigates its frame;
     without it the frame is shown exactly as it was left. */
  function activate(id, url) {
    if (!tabById(id)) return;
    const fr = ensure(id, url ? url.href : undefined);
    if (url && fr.loaded && fr.win) {
      try {
        const cur = fr.win.location;
        const same = fileOf(cur) === fileOf(url) && !url.search && !url.hash;
        if (!same && cur.href !== url.href) fr.win.location.replace(url.href);
      } catch { fr.el.src = url.href; }
    }
    if (active === id) { paintChrome(); return; }
    const prev = frames[active];
    if (prev) {
      setActiveClass(prev, false);
      const at = history.indexOf(active);
      if (at >= 0) history.splice(at, 1);
      history.push(active);
      if (history.length > 12) history.shift();
    }
    const hi = history.indexOf(id);
    if (hi >= 0) history.splice(hi, 1);
    active = id;
    setActiveClass(fr, true);
    setPill(id);
    root.dataset.mnNav = id;
    pushVars(fr);
    paintChrome();
    if (prev) notify(prev, false);
    notify(fr, true);
    if (fr.win && fr.loaded) window.setTimeout(() => report(fr.win), 120);
  }

  function open(href) {
    let url = null;
    try { url = new URL(String(href), window.location.href); } catch { return; }
    const id = tabForUrl(url);
    if (!id) {
      const fr = frames[active];
      try { fr.win.location.assign(url.href); } catch { /* nothing active */ }
      return;
    }
    activate(id, url);
  }

  /* ------------------------------------------------------------------ *
   * Bar
   * ------------------------------------------------------------------ */
  function buildBar() {
    const nav = document.createElement('nav');
    nav.className = 'mn-nav';
    nav.id = 'mnNav';
    nav.setAttribute('aria-label', 'Main navigation');
    nav.dataset.ready = 'false';
    nav.style.setProperty('--mn-count', String(TABS.length));
    nav.style.setProperty('--mn-i', '0');
    nav.innerHTML = `<div class="mn-track"><span class="mn-pill" aria-hidden="true"></span>${TABS.map((t) => `
      <a class="mn-tab" href="${t.href}" data-tab="${t.id}">
        <svg class="mn-ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[t.icon]}</svg>
        <span class="mn-label">${t.label}</span>
      </a>`).join('')}</div>`;
    nav.addEventListener('click', (event) => {
      const link = event.target.closest('.mn-tab');
      if (!link) return;
      event.preventDefault();
      const id = link.dataset.tab;
      if (id === active) return retap(id);
      activate(id);
    });
    document.body.append(nav);
    const ready = () => { nav.dataset.ready = 'true'; };
    requestAnimationFrame(() => requestAnimationFrame(ready));
    return nav;
  }

  /* A second tap: a sub-page of the tab (an app behind More) goes back to the
     tab's own page; otherwise the page scrolls to the top. */
  function retap(id) {
    const fr = frames[id];
    if (!fr || !fr.win) return;
    try {
      const root0 = tabById(id).href.split('/').pop();
      if (fileOf(fr.win.location) !== root0) { fr.win.location.replace(tabById(id).href); return; }
      fr.win.dispatchEvent(new fr.win.CustomEvent('mn:scrolltop'));
    } catch { /* ignore */ }
  }

  /* ------------------------------------------------------------------ *
   * Preloading, one tab at a time, when the device is idle
   * ------------------------------------------------------------------ */
  let preloadTimer = 0;
  function preloadList() {
    const mem = Number(navigator.deviceMemory || 0);
    if (navigator.connection && navigator.connection.saveData) return ['calendar'];
    if (mem && mem <= 2) return ['calendar'];
    // Android WebView often reports no deviceMemory at all: unknown memory
    // is treated as low memory, not as plenty. Preloading every tab (the
    // agent page alone parses ~5 MB) on a small phone risks an OOM kill;
    // a tab still loads on first tap.
    if (!mem || mem <= 3) return ['calendar', 'agent'];
    return PRELOAD;
  }
  function queuePreload() {
    if (preloadTimer) return;
    const first = frames[active];
    if (!first || !first.loaded) return;
    // Everything created so far has to be loaded before the next one starts.
    if (Object.keys(frames).some((id) => !frames[id].loaded)) return;
    const next = preloadList().find((id) => !frames[id]);
    if (!next) return;
    const run = () => { preloadTimer = 0; if (!frames[next]) ensure(next); };
    const idle = () => {
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 4000 });
      else window.setTimeout(run, 200);
    };
    preloadTimer = window.setTimeout(idle, 700);
  }

  /* ------------------------------------------------------------------ *
   * Back button, deep links, app lifecycle
   * ------------------------------------------------------------------ */
  const PAGES = Object.freeze({
    home: 'home.html', academic: 'academic.html', agent: 'agent.html', calendar: 'calendar.html', more: 'more.html',
    browser: 'browser.html', store: 'store.html', notes: 'my-note.html', reminder: 'reminder.html', habits: 'profit.html',
    shelf: 'openshelf.html', bluetooth: 'Bluetooth.html',
  });

  function goBack() {
    const fr = frames[active];
    // 1. an app may cancel it (a sheet to close, a screen to leave).
    try {
      const win = fr && fr.win;
      if (win && !win.document.dispatchEvent(new win.CustomEvent('myapp:back', { cancelable: true, bubbles: true }))) return true;
    } catch { /* ignore */ }
    // 2. a sub-page of the tab goes back to the tab's page.
    try {
      const tab = tabById(active);
      if (fr && fr.win && fileOf(fr.win.location) !== tab.href.split('/').pop()) { fr.win.location.replace(tab.href); return true; }
    } catch { /* ignore */ }
    // 3. the previous tab, else the root tab (Agent), else leave.
    const prev = history.pop();
    if (prev) { activate(prev); history.splice(history.indexOf(active), 1); return true; }
    if (active !== 'agent') { activate('agent'); return true; } // Agent is the root tab
    return false;
  }

  function wireNative() {
    const app = window.NativeKit && window.NativeKit.app;
    if (!app) return;
    (async () => {
      try {
        if (app.onBackButton) {
          await app.onBackButton(() => { if (!goBack()) { try { app.exit && app.exit(); } catch { /* ignore */ } } });
        }
        if (app.onUrlOpen) {
          await app.onUrlOpen((event) => {
            const raw = String((event && event.url) || '');
            const m = /^[a-z]+:\/\/([^/?#]+)/i.exec(raw);
            const page = m && PAGES[m[1].toLowerCase()];
            if (!page) return;
            // An external link may prefill (e.g. ?ask=) but must not change
            // app chrome state: drop the shell switch from forwarded queries.
            const hashAt = raw.indexOf('#');
            const hash = hashAt >= 0 ? raw.slice(hashAt) : '';
            const noHash = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
            const params = new URLSearchParams(noHash.includes('?') ? noHash.slice(noHash.indexOf('?') + 1) : '');
            params.delete('shell');
            const q = params.toString();
            open('./' + page + (q ? '?' + q : '') + hash);
          });
        }
      } catch { /* the listeners are optional on older hosts */ }
    })();
  }

  document.addEventListener('visibilitychange', () => {
    const was = appPaused;
    appPaused = document.hidden;
    if (was === appPaused) return;
    const fr = frames[active];
    if (fr) notify(fr, !appPaused);
  });

  /* ------------------------------------------------------------------ *
   * Start
   * ------------------------------------------------------------------ */
  window.__MYAPP_SHELL__ = {
    attach(win, info) {
      const id = tabOfWindow(win);
      const fr = id && frames[id];
      if (!fr) return null;
      fr.win = win;
      fr.loaded = false;
      const edge = !!(info && info.edge);
      if (edge !== fr.edge) { fr.edge = edge; fr.el.dataset.edge = edge ? 'true' : 'false'; }
      store.set('mn:edge:' + id, edge ? '1' : '0');
      defineVisibility(fr);
      pushVars(fr);
      return { id, color: fr.color || null };
    },
    report, open, tabForUrl, tabOfWindow,
    get active() { return active; },
    tabs: TABS,
  };

  function start() {
    stage = document.getElementById('mnStage');
    topStrip = document.getElementById('mnTopStrip');
    baseStrip = document.getElementById('mnBase');
    navEl = buildBar();
    rememberInsets();
    wireNative();
    let first = 'agent'; // the agent is the product: first launch opens it (deep links below still win)
    let url;
    try {
      const q = new URLSearchParams(window.location.search);
      const go = q.get('go') || q.get('tab');
      if (go) {
        const asTab = tabById(go);
        if (asTab) first = asTab.id;
        else {
          const u = new URL(go, window.location.href);
          const id = tabForUrl(u);
          if (id) { first = id; url = u; }
        }
      } else if (window.location.hash) {
        const asTab = tabById(window.location.hash.slice(1));
        if (asTab) first = asTab.id;
      }
    } catch { /* agent */ }
    activate(first, url);
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
