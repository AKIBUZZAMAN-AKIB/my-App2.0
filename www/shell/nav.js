/* ==========================================================================
   My App — the 5-button bottom bar, shared by every main app page.

   This file is injected at build time (scripts/prepare-web.mjs) into every
   root page, so the shipped HTML files stay untouched while each one still
   runs as a real top-level page with a live native bridge.
   ========================================================================== */

(() => {
  'use strict';
  if (window.__MYAPP_NAV__) return;
  window.__MYAPP_NAV__ = true;

  /* The five destinations of the bottom bar. `files` lists every main app page
     that belongs to that destination — the extra apps behind "More" keep their
     own top-level page and simply light up the More tab. */
  const TABS = [
    { id: 'home', label: 'Home', icon: 'home', href: './home.html', files: ['index.html', 'home.html', ''] },
    { id: 'academic', label: 'Academic', icon: 'book', href: './academic.html', files: ['academic.html'] },
    { id: 'agent', label: 'Agent', icon: 'spark', href: './agent.html', files: ['agent.html'] },
    { id: 'calendar', label: 'Calendar', icon: 'calendar', href: './calendar.html', files: ['calendar.html'] },
    { id: 'more', label: 'More', icon: 'grid', href: './more.html', files: ['more.html', 'browser.html', 'Bluetooth.html', 'my-note.html', 'openshelf.html', 'reminder.html', 'store.html', 'habit-tracker.html'] },
  ];

  const ICONS = {
    home: '<path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/>',
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19v3H6.5"/>',
    spark: '<path d="M12 3.5 13.7 9l5.3 1.8-5.3 1.8L12 18l-1.7-5.4L5 10.8 10.3 9z"/><path d="M18.5 16.5l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.6"/><path d="M3.5 10h17M8 3.5v3M16 3.5v3M8 14h2.5M8 17.5h2.5M14 14h2.5"/>',
    grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="2.2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2.2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2.2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2.2"/>',
  };

  const icon = (name) => `<svg class="mn-ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

  const currentFile = (() => {
    const path = location.pathname.split('/').pop() || '';
    return path || 'index.html';
  })();
  const activeTab = (TABS.find((tab) => tab.files.includes(currentFile)) || TABS[0]).id;

  function showPending(nav, link) {
    document.documentElement.dataset.mnLeaving = 'true';
    nav.querySelectorAll('.mn-tab[aria-current]').forEach((tab) => tab.removeAttribute('aria-current'));
    link.setAttribute('aria-current', 'page');
    link.dataset.pending = 'true';
    if (!document.getElementById('mnProgress')) {
      const bar = document.createElement('div');
      bar.id = 'mnProgress';
      bar.className = 'mn-progress';
      bar.setAttribute('aria-hidden', 'true');
      document.body.append(bar);
    }
  }

  // Coming back with the Back button restores the page from the bfcache: clear the pending state.
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    delete document.documentElement.dataset.mnLeaving;
    document.getElementById('mnProgress')?.remove();
    document.querySelectorAll('.mn-tab').forEach((tab) => {
      delete tab.dataset.pending;
      if (tab.dataset.tab === activeTab) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
    });
  });

  function build() {
    const nav = document.createElement('nav');
    nav.className = 'mn-nav';
    nav.id = 'mnNav';
    nav.setAttribute('aria-label', 'Main navigation');
    nav.innerHTML = TABS.map((tab) => `
      <a class="mn-tab" href="${tab.href}" data-tab="${tab.id}"
         ${tab.id === activeTab ? 'aria-current="page"' : ''}>
        ${icon(tab.icon)}
        <span class="mn-label">${tab.label}</span>
      </a>`).join('');
    document.body.append(nav);

    nav.addEventListener('click', (event) => {
      const link = event.target.closest('.mn-tab');
      if (!link) return;

      // Only a tap on the page we are ALREADY on just scrolls to the top. An app
      // that lives behind "More" (store, browser, notes…) still belongs to the
      // More tab, so the old check swallowed the tap and the More panel never
      // opened from those apps.
      const targetFile = (link.getAttribute('href') || '').split('/').pop();
      if (targetFile && targetFile === currentFile) {
        event.preventDefault();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      event.preventDefault();
      // Instant feedback: the old page stays on screen until the next one has
      // parsed (up to ~1.5 s for the big apps), so mark the tapped tab as active
      // and start a progress bar in the SAME frame as the tap.
      showPending(nav, link);
      // Let that frame paint, then navigate (one rAF, not a timer: no added delay).
      const href = link.getAttribute('href');
      requestAnimationFrame(() => setTimeout(() => { location.href = href; }, 0));
    });

    return nav;
  }

  /* ------------------------------------------------------------------ *
   * System navigation strip
   *
   * The app is edge-to-edge, so the phone's own back/home/recents buttons sat
   * on top of live page pixels. `--safe-area-inset-bottom` is published by
   * MainActivity; this strip paints exactly that band in the page's OWN colour,
   * so the content above it always stays complete and nothing bleeds through.
   * ------------------------------------------------------------------ */
  const TRANSPARENT = new Set(['', 'transparent', 'rgba(0, 0, 0, 0)', 'rgba(0,0,0,0)']);

  function resolvePageColor() {
    const read = (element) => {
      if (!element) return null;
      const value = getComputedStyle(element).backgroundColor;
      return value && !TRANSPARENT.has(value.replace(/\s+/g, ' ').trim()) ? value : null;
    };
    return read(document.body)
      || read(document.documentElement)
      || getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
      || '#060b16';
  }

  /* ------------------------------------------------------------------ *
   * Content clearance
   *
   * The bar floats over the page, so the last few lines of a page that scrolls
   * with the document could sit behind it. Pages that scroll through their own
   * container are left alone (their layout is theirs); a plain document scroller
   * gets an inert spacer so everything stays readable ABOVE the bar — that is
   * the boundary the app promises.
   * ------------------------------------------------------------------ */
  function ensureContentClearance() {
    const scroller = document.scrollingElement || document.documentElement;
    if (!scroller) return;
    const scrollable = scroller.scrollHeight - scroller.clientHeight > 4;
    const existing = document.getElementById('mnClearance');
    if (!scrollable) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    const spacer = document.createElement('div');
    spacer.id = 'mnClearance';
    spacer.className = 'mn-clearance';
    spacer.setAttribute('aria-hidden', 'true');
    document.body.append(spacer);
  }

  /* A page with a fixed-height layout (height: 100vh, a flex column, a composer
     docked at the bottom) does not scroll, so the spacer above cannot help: its
     bottom controls would sit behind the bar. When a visible control is found
     there, the body is given the bar's height as bottom padding, so a new page
     needs no code for it. Pages that already end above the bar are untouched. */
  function ensureBottomControls() {
    const root = document.documentElement;
    if (root.classList.contains('nk-keyboard')) return;
    const nav = document.getElementById('mnNav');
    if (!nav || nav.dataset.hidden === 'true') return;
    if (root.classList.contains('mn-reserve-bottom')) {
      // Keep the reserved band equal to the bar as it is really drawn.
      const top = nav.getBoundingClientRect().top;
      if (top > 0 && top < window.innerHeight) root.style.setProperty('--mn-reserve', Math.ceil(window.innerHeight - top) + 'px');
      return;
    }
    const scroller = document.scrollingElement || root;
    if (scroller.scrollHeight - scroller.clientHeight > 4) return; // the spacer covers it
    const barTop = nav.getBoundingClientRect().top;
    if (!(barTop > 0 && barTop < window.innerHeight)) return;
    const controls = document.querySelectorAll('input:not([type=hidden]), textarea, select, button, [contenteditable="true"], [contenteditable=""], a[href]');
    for (const el of controls) {
      if (nav.contains(el) || el.closest('.mn-base')) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.top >= window.innerHeight) continue;
      if (r.bottom > barTop + 2) {
        const style = window.getComputedStyle(el);
        if (style.visibility === 'hidden' || style.pointerEvents === 'none') continue;
        root.style.setProperty('--mn-reserve', Math.ceil(window.innerHeight - barTop) + 'px');
        root.classList.add('mn-reserve-bottom');
        return;
      }
    }
  }

  /**
   * Reads the sRGB channels of any CSS colour (the pages use oklch(), which
   * getComputedStyle hands back verbatim). A 1x1 canvas normalises it; if the
   * canvas is unavailable the app's dark default is kept.
   */
  function colorLuminance(cssColor) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return null;
      context.fillStyle = '#060b16';
      context.fillStyle = cssColor;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      const channel = (value) => {
        const v = value / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    } catch { return null; }
  }

  function applySystemBarTone(light) {
    try {
      // "light" = the BACKGROUND is light, so the icons must be dark.
      window.NativeKitImmersive?.setBarsTone?.(light ? 'light' : 'dark');
    } catch { /* plain web target: no native bars to tint */ }
  }

  let baseGuard = null;
  function paintBase() {
    if (!baseGuard || !baseGuard.isConnected) return;
    const color = resolvePageColor();
    baseGuard.style.setProperty('--mn-base-color', color);

    // The bar itself is painted in the same colour as the page, and its ink
    // follows the measured tone — so the navigation always looks like part of
    // the app rather than a dark glass slab on a light one (or vice versa).
    const root = document.documentElement;
    root.style.setProperty('--mn-page-color', color);
    // Remembered so the NEXT page can paint this colour before it renders,
    // which is what removes the blank frame while switching apps.
    try { localStorage.setItem('mn:color', color); } catch { /* private mode */ }
    const luminance = colorLuminance(color);
    if (luminance != null) {
      const light = luminance > 0.45;
      root.dataset.mnTone = light ? 'light' : 'dark';
      applySystemBarTone(light);
    }
  }

  function mountBaseGuard() {
    if (baseGuard && baseGuard.isConnected) return baseGuard;
    const strip = document.createElement('div');
    strip.className = 'mn-base';
    strip.id = 'mnBase';
    strip.setAttribute('aria-hidden', 'true');
    document.body.append(strip);
    baseGuard = strip;
    paintBase();
    // The page colour can arrive late (theme boot, a page that paints itself
    // after its first frame) or change with the system theme / orientation.
    window.setTimeout(paintBase, 250);
    window.setTimeout(paintBase, 1200);
    window.setTimeout(ensureContentClearance, 300);
    window.setTimeout(ensureContentClearance, 1400);
    window.addEventListener('resize', () => window.setTimeout(ensureContentClearance, 120), { passive: true });
    window.setTimeout(ensureBottomControls, 400);
    window.setTimeout(ensureBottomControls, 1500);
    window.addEventListener('resize', () => window.setTimeout(ensureBottomControls, 160), { passive: true });
    window.addEventListener('resize', paintBase, { passive: true });
    window.addEventListener('pageshow', paintBase);
    document.addEventListener('visibilitychange', paintBase);
    try {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', paintBase);
    } catch { /* older WebViews: the timeouts above still cover it */ }
    return strip;
  }

  function setHidden(hidden) {
    const nav = document.getElementById('mnNav');
    if (!nav) return;
    nav.dataset.hidden = hidden ? 'true' : 'false';
    nav.style.pointerEvents = hidden ? 'none' : '';
  }

  /* Native-feeling app switches: by the time the finger lands, the destination
     document is already in the WebView's cache, so the tap paints instantly. */
  function wirePrefetch(nav) {
    const warmed = new Set();
    const warm = (event) => {
      const link = event.target && event.target.closest ? event.target.closest('.mn-tab') : null;
      if (!link) return;
      const href = link.getAttribute('href');
      if (!href || warmed.has(href)) return;
      warmed.add(href);
      const tag = document.createElement('link');
      tag.rel = 'prefetch';
      tag.href = href;
      tag.as = 'document';
      document.head.append(tag);
    };
    nav.addEventListener('pointerdown', warm, { passive: true });
    nav.addEventListener('pointerover', warm, { passive: true, capture: true });
  }

  /* The bar is permanent: scrolling never hides it, so it always sits right
     above the phone's system buttons. Only the on-screen keyboard moves it out
     of the way, because the app's composer needs that space. */
  function wireAutoHide(nav) {
    let hidden = false;
    let typed = false;

    const reveal = () => { if (hidden) { hidden = false; setHidden(false); } };
    const conceal = () => { if (!hidden) { hidden = true; setHidden(true); } };

    // Never sit on top of the on-screen keyboard or a focused field.
    document.addEventListener('focusin', (event) => {
      const el = event.target;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
        typed = true;
        conceal();
      }
    });
    document.addEventListener('focusout', () => {
      window.setTimeout(() => {
        const active = document.activeElement;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return;
        typed = false;
        reveal();
      }, 120);
    });

    // The native shell marks <html> with nk-keyboard while the keyboard is up.
    // It shrinks the WebView itself, so innerHeight and visualViewport shrink
    // together and the size check below cannot see the keyboard: this class is
    // the reliable signal on the phone.
    const root = document.documentElement;
    const nativeKeyboard = () => root.classList.contains('nk-keyboard');
    if (typeof MutationObserver === 'function') {
      let wasOpen = nativeKeyboard();
      if (wasOpen) conceal();
      new MutationObserver(() => {
        const open = nativeKeyboard();
        if (open === wasOpen) return;
        wasOpen = open;
        if (open) conceal();
        else if (!typed) reveal();
      }).observe(root, { attributes: true, attributeFilter: ['class'] });
    }

    // In a plain browser visualViewport shrinks when the keyboard opens, even
    // when no field is focused.
    const vv = window.visualViewport;
    if (vv) {
      const onResize = () => {
        const shrunk = window.innerHeight - vv.height > 140;
        if (shrunk || nativeKeyboard()) conceal();
        else if (!typed) reveal();
      };
      vv.addEventListener('resize', onResize, { passive: true });
    }

    // A double tap on the very bottom edge re-opens a hidden bar (no app content
    // is stolen: the listener only reacts inside the bar's own hit area).
    nav.addEventListener('touchstart', reveal, { passive: true });
  }

  function mount() {
    if (!document.body) { document.addEventListener('DOMContentLoaded', mount, { once: true }); return; }
    mountBaseGuard();
    const nav = build();
    document.documentElement.dataset.mnNav = activeTab;
    wireAutoHide(nav);
    wirePrefetch(nav);
  }

  mount();
})();
