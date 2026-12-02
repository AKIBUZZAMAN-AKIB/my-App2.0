/* ==========================================================================
   My App — the 5-button bottom bar, shared by every main app page.

   This file is injected at build time (scripts/prepare-web.mjs) into every
   root page, so the shipped HTML files stay untouched while each one still
   runs as a real top-level page with a live native bridge.

   It runs BLOCKING at the end of <head> (not deferred): the bar is mounted the
   instant <body> exists, so it is part of the page's very first frame. A
   deferred bar used to appear only after the whole page had parsed, which is
   why the buttons vanished and came back on every app switch.
   ========================================================================== */

(() => {
  'use strict';
  if (window.__MYAPP_NAV__) return;
  window.__MYAPP_NAV__ = true;
  // A hidden copy of a page that answers one agent tool request (bridge/builtin-page-tools.ts)
  // gets no bar and no native glue (back button, deep links): those belong to the visible page.
  if (window !== window.top && /[?&]nkAgentHidden=1(?:&|$)/.test(window.location.search)) return;

  /* The five destinations of the bottom bar. `files` lists every main app page
     that belongs to that destination — the extra apps behind "More" keep their
     own top-level page and simply light up the More tab. */
  const TABS = [
    { id: 'home', label: 'Home', icon: 'home', href: './home.html', files: ['index.html', 'home.html', ''] },
    { id: 'academic', label: 'Academic', icon: 'book', href: './academic.html', files: ['academic.html'] },
    { id: 'agent', label: 'Agent', icon: 'spark', href: './agent.html', files: ['agent.html'] },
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

  const icon = (name) => `<svg class="mn-ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

  const currentFile = (() => {
    const path = location.pathname.split('/').pop() || '';
    return path || 'index.html';
  })();
  const activeTab = (TABS.find((tab) => tab.files.includes(currentFile)) || TABS[0]).id;

  const activeIndex = Math.max(0, TABS.findIndex((tab) => tab.id === activeTab));

  /* ------------------------------------------------------------------ *
   * The sliding pill
   *
   * Each app is its own page, so a tab switch is a real navigation and the
   * new page builds a new bar. To make the pill glide anyway, the leaving
   * page starts the slide and writes down when it started (sessionStorage);
   * the arriving page picks the same slide up at the same point in time, so
   * the motion carries on across the page change instead of restarting.
   * ------------------------------------------------------------------ */
  const SLIDE_KEY = 'mn:slide';
  const SLIDE_MS = 620;
  // Same curve as --mn-spring in nav.css (a damped spring, ~5% overshoot).
  const SPRING = 'linear(0, 0.029, 0.104, 0.207, 0.323, 0.443, 0.558, 0.664, 0.757, 0.837, 0.902, 0.953, 0.991, 1.019, 1.038, 1.049, 1.054, 1.054, 1.051, 1.047, 1.041, 1.034, 1.028, 1.022, 1.016, 1.011, 1.007, 1.004, 1.002, 1, 0.999, 0.998, 0.997, 0.997, 0.997, 0.997, 1)';
  const SPRING_FALLBACK = 'cubic-bezier(0.34, 1.3, 0.5, 1)';
  let slideWritten = false;

  const reducedMotion = () => {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
  };

  function writeSlide(from, to, startedAt) {
    try { sessionStorage.setItem(SLIDE_KEY, JSON.stringify({ from, to, t: startedAt })); } catch { /* storage off */ }
    slideWritten = true;
  }

  function readSlide() {
    try {
      const raw = sessionStorage.getItem(SLIDE_KEY);
      sessionStorage.removeItem(SLIDE_KEY);
      if (!raw) return null;
      const slide = JSON.parse(raw);
      if (!slide || typeof slide.from !== 'number' || typeof slide.t !== 'number') return null;
      return slide;
    } catch { return null; }
  }

  function setPill(nav, index) {
    nav.style.setProperty('--mn-i', String(index));
    nav.querySelectorAll('.mn-tab').forEach((tab, i) => {
      if (i === index) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    });
  }

  /* Continue a slide that the previous page started. */
  function continueSlide(nav) {
    const slide = readSlide();
    if (!slide || slide.from === activeIndex || slide.from < 0 || slide.from >= TABS.length) return;
    const elapsed = Math.max(0, Date.now() - slide.t);
    if (elapsed >= SLIDE_MS || reducedMotion()) return;
    const pill = nav.querySelector('.mn-pill');
    if (!pill || typeof pill.animate !== 'function') return;
    const frames = [
      { transform: `translateX(${slide.from * 100}%)` },
      { transform: `translateX(${activeIndex * 100}%)` },
    ];
    const timing = { duration: SLIDE_MS, delay: -elapsed, fill: 'backwards' };
    try {
      pill.animate(frames, { ...timing, easing: SPRING });
    } catch {
      try { pill.animate(frames, { ...timing, easing: SPRING_FALLBACK }); } catch { /* no WAAPI */ }
    }
    // The icon/label colours cross over in step with the pill.
    const tabs = nav.querySelectorAll('.mn-tab');
    const colour = { duration: 280, delay: -Math.min(elapsed, 279), easing: 'ease', fill: 'backwards' };
    try {
      tabs[slide.from]?.animate([{ color: 'var(--mn-ink-active)' }, { color: 'var(--mn-ink)' }], colour);
      tabs[activeIndex]?.animate([{ color: 'var(--mn-ink)' }, { color: 'var(--mn-ink-active)' }], colour);
    } catch { /* colours simply land */ }
  }

  function build() {
    const nav = document.createElement('nav');
    nav.className = 'mn-nav';
    nav.id = 'mnNav';
    nav.setAttribute('aria-label', 'Main navigation');
    nav.dataset.ready = 'false';
    nav.style.setProperty('--mn-count', String(TABS.length));
    nav.style.setProperty('--mn-i', String(activeIndex));
    nav.innerHTML = `<div class="mn-track"><span class="mn-pill" aria-hidden="true"></span>${TABS.map((tab) => `
      <a class="mn-tab" href="${tab.href}" data-tab="${tab.id}"
         ${tab.id === activeTab ? 'aria-current="page"' : ''}>
        ${icon(tab.icon)}
        <span class="mn-label">${tab.label}</span>
      </a>`).join('')}</div>`;
    document.body.append(nav);

    continueSlide(nav);
    // From the next frames on, a change of --mn-i animates (not the first paint).
    const ready = () => { nav.dataset.ready = 'true'; };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(ready));
    else window.setTimeout(ready, 32);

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
      // The pill starts gliding right away, in this page; the next page carries
      // the same slide on from where it is by then.
      const tabs = [...nav.querySelectorAll('.mn-tab')];
      const to = tabs.indexOf(link);
      const from = Number(nav.style.getPropertyValue('--mn-i')) || 0;
      if (to >= 0 && to !== from) {
        writeSlide(from, to, Date.now());
        setPill(nav, to);
      }
      document.documentElement.dataset.mnLeaving = 'true';
      location.href = link.getAttribute('href');
    });

    // Any other way of leaving (hardware back, a link inside the app, the agent
    // opening an app) still lets the next page slide in from this tab.
    window.addEventListener('pagehide', () => {
      if (!slideWritten) writeSlide(activeIndex, -1, Date.now());
    });
    // Coming back from the back/forward cache: this page is shown again exactly
    // as it was left (pill already on the other tab), so put it back.
    window.addEventListener('pageshow', (event) => {
      if (!event.persisted) return;
      slideWritten = false;
      delete document.documentElement.dataset.mnLeaving;
      nav.dataset.ready = 'false';
      setPill(nav, activeIndex);
      continueSlide(nav);
      requestAnimationFrame(() => requestAnimationFrame(ready));
    });

    return nav;
  }

  /* ------------------------------------------------------------------ *
   * The system inset, remembered
   *
   * MainActivity publishes --safe-area-inset-bottom only after the page has
   * loaded, so the bar used to start at the very bottom and then jump up by
   * the height of the phone's own buttons. The last real value is kept, and
   * shell/theme-boot.js puts it back before the first frame.
   * ------------------------------------------------------------------ */
  function rememberInsets() {
    const root = document.documentElement;
    const save = () => {
      if (root.classList.contains('nk-keyboard')) return;
      const bottom = root.style.getPropertyValue('--safe-area-inset-bottom').trim();
      if (!bottom || root.dataset.mnInsetCached === bottom) return;
      try { localStorage.setItem('mn:inset-bottom', bottom); } catch { /* private mode */ }
    };
    save();
    if (typeof MutationObserver === 'function') {
      new MutationObserver(save).observe(root, { attributes: true, attributeFilter: ['style', 'class'] });
    }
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

  /* ------------------------------------------------------------------ *
   * Bottom clearance for full-screen layouts
   *
   * Many apps are one screen tall: a frame of height 100dvh (or inset: 0) that
   * lays its content out inside itself, with its own scroller — the Calendar
   * is one. 100dvh is the WHOLE screen, so the last row of such a layout
   * always ended behind the bar. The old fix padded <body>, which cannot
   * shrink a 100dvh child, so it never helped those apps.
   *
   * This finds what really sits behind the bar (hit-testing a few points in
   * the bar's band, so content clipped away inside a scroller does not count),
   * walks up from it to the full-screen frame it belongs to, and gives THAT
   * frame the bar's height as bottom padding: the frame keeps its size, its
   * background still reaches under the glass, and everything inside is laid
   * out above the bar. Each try is measured: a frame that grows instead of
   * shrinking its content is put back and the next one inward is tried.
   * Pages that already end above the bar are untouched; a page can opt out
   * with <meta name="mn-bottom-clearance" content="off">, or name its frame
   * itself with a data-mn-frame attribute.
   * ------------------------------------------------------------------ */
  const CONTENT_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'IMG', 'SVG', 'CANVAS', 'VIDEO', 'LABEL', 'svg']);
  const clearanceOff = () => {
    const meta = document.querySelector('meta[name="mn-bottom-clearance"]');
    return !!meta && /^(off|false|no|0)$/i.test((meta.getAttribute('content') || '').trim());
  };

  function isChrome(el) {
    return !el || el === document.documentElement || el === document.body
      || !!(el.closest && el.closest('#mnNav, #mnBase, #mnClearance'));
  }

  /* Something a person would miss if it hid behind the bar: text, a control,
     an image, anything tappable, or a box edge (a grid line of a calendar row). */
  function looksLikeContent(el) {
    if (isChrome(el)) return false;
    if (CONTENT_TAGS.has(el.tagName) || el.isContentEditable || el.getAttribute('role') === 'button') return true;
    for (const node of el.childNodes) {
      if (node.nodeType === 3 && node.textContent.trim()) return true;
    }
    const style = window.getComputedStyle(el);
    if (style.cursor === 'pointer') return true;   // something to tap
    return parseFloat(style.borderLeftWidth) > 0 || parseFloat(style.borderRightWidth) > 0
      || parseFloat(style.borderTopWidth) > 0;
  }

  /* The topmost real content under the bar's band, or null. */
  function contentUnderBar(nav, barTop) {
    if (typeof document.elementsFromPoint !== 'function') return null;
    const width = window.innerWidth;
    const band = window.innerHeight - barTop;
    const ys = [barTop + Math.min(8, band / 4), barTop + band / 2];
    // Denser on the right, where floating action buttons live.
    const xs = [0.08, 0.22, 0.36, 0.5, 0.64, 0.76, 0.84, 0.9, 0.95].map((f) => Math.round(width * f));
    for (const y of ys) {
      for (const x of xs) {
        const stack = document.elementsFromPoint(x, y);
        for (const el of stack) {
          if (nav.contains(el) || el.id === 'mnBase') continue;
          if (el === document.body || el === document.documentElement) break;
          if (looksLikeContent(el)) return el;
        }
      }
    }
    return null;
  }

  function applyFrame(el, gapBelow) {
    const style = window.getComputedStyle(el);
    el.style.setProperty('--mn-frame-pad', style.paddingBottom || '0px');
    // A frame that already stops short of the screen's edge needs only the rest.
    if (gapBelow > 1) el.style.setProperty('--mn-frame-extra', `max(0px, calc(var(--mn-reserve, 0px) - ${Math.round(gapBelow)}px))`);
    el.dataset.mnFrame = 'auto';
  }

  function clearFrame(el) {
    delete el.dataset.mnFrame;
    el.style.removeProperty('--mn-frame-pad');
    el.style.removeProperty('--mn-frame-extra');
  }

  /* Pad the outermost full-screen frame that really shrinks its content. */
  function clearFrameFor(target, barTop) {
    const vh = window.innerHeight;
    const candidates = [];
    for (let el = target.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (el.hasAttribute('data-mn-frame')) return false;   // already clear: never pad twice
      const r = el.getBoundingClientRect();
      if (r.bottom > barTop + 2 && r.bottom <= vh + 2 && r.height >= vh * 0.4) candidates.unshift(el);
    }
    for (const el of candidates) {
      const before = el.getBoundingClientRect();
      const position = window.getComputedStyle(el).position;
      applyFrame(el, vh - before.bottom);
      const after = el.getBoundingClientRect();
      const grew = after.height > before.height + 1;
      const overflowY = window.getComputedStyle(el).overflowY;
      const scrolls = overflowY === 'auto' || overflowY === 'scroll';
      // Content that no longer fits pokes out under the bar again, unless the
      // frame itself scrolls (then the padding is just more room at the end).
      const spills = !scrolls && el.scrollHeight > el.clientHeight + 1;
      if (!grew && !spills) return true;
      clearFrame(el);
      if (position === 'fixed') break;   // nothing above a fixed layer moves it
    }
    return false;
  }

  function ensureBottomControls() {
    const root = document.documentElement;
    if (root.classList.contains('nk-keyboard') || clearanceOff()) return;
    const nav = document.getElementById('mnNav');
    if (!nav || nav.dataset.hidden === 'true') return;
    const barTop = nav.getBoundingClientRect().top;
    if (!(barTop > 0 && barTop < window.innerHeight)) return;
    // Keep the band equal to the bar as it is really drawn.
    root.style.setProperty('--mn-reserve', Math.ceil(window.innerHeight - barTop) + 'px');

    // Frames an app named itself.
    document.querySelectorAll('[data-mn-frame]:not([data-mn-frame="auto"])').forEach((el) => {
      if (!el.style.getPropertyValue('--mn-frame-pad')) {
        el.style.setProperty('--mn-frame-pad', window.getComputedStyle(el).paddingBottom || '0px');
      }
    });

    const scroller = document.scrollingElement || root;
    const documentScrolls = scroller.scrollHeight - scroller.clientHeight > 4;
    const tried = new Set();
    for (let round = 0; round < 6; round += 1) {
      const target = contentUnderBar(nav, barTop);
      if (!target || tried.has(target)) return;
      tried.add(target);
      // A floating button or a docked footer is placed against the screen, so
      // padding cannot move it: it is lifted by the bar's height instead.
      const floating = floatingLayerOf(target);
      if (floating) {
        if (floating.hasAttribute('data-mn-lift')) return;
        floating.setAttribute('data-mn-lift', '');
        continue;
      }
      if (clearFrameFor(target, barTop)) continue;
      // A plain page that flows in the document: the spacer (when it scrolls)
      // or a padded body (when it does not) keeps its end above the bar.
      if (!documentScrolls && !root.classList.contains('mn-reserve-bottom')) {
        root.classList.add('mn-reserve-bottom');
        continue;
      }
      return;
    }
  }

  /* The fixed / absolutely placed layer the target belongs to, when that layer
     is small enough to be a floating control (a FAB, a toast, a footer) rather
     than a whole screen. */
  function floatingLayerOf(target) {
    const vh = window.innerHeight;
    for (let el = target; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (el.hasAttribute('data-mn-frame')) return null;
      const position = window.getComputedStyle(el).position;
      if (position !== 'fixed' && position !== 'absolute') continue;
      const r = el.getBoundingClientRect();
      if (r.height >= vh * 0.6) return null;
      // Placed against the bottom of the screen (or of a screen-tall frame).
      return r.bottom > vh - (vh * 0.35) ? el : null;
    }
    return null;
  }

  /* Layouts change after load (an SPA renders late, opens a view, the window
     turns): look again, cheaply, whenever the page settles. */
  let clearanceTimer = 0;
  function scheduleClearance(delay = 180) {
    if (clearanceTimer) return;
    clearanceTimer = window.setTimeout(() => {
      clearanceTimer = 0;
      ensureContentClearance();
      ensureBottomControls();
    }, delay);
  }

  function watchLayout() {
    try {
      new MutationObserver((records) => {
        // A page that rebuilds its body must not take the bar with it.
        const nav = document.getElementById('mnNav');
        if (!nav && navEl && !navEl.isConnected) document.body.append(navEl);
        for (const record of records) {
          const node = record.target;
          if (node && node.closest && node.closest('#mnNav, #mnBase')) continue;
          scheduleClearance();
          return;
        }
      }).observe(document.body, { childList: true, subtree: true });
    } catch { /* timers below still cover it */ }
    try {
      new ResizeObserver(() => scheduleClearance(120)).observe(document.body);
    } catch { /* older WebView */ }
    window.addEventListener('resize', () => scheduleClearance(160), { passive: true });
    window.addEventListener('load', () => scheduleClearance(60));
    window.setTimeout(() => scheduleClearance(0), 400);
    window.setTimeout(() => scheduleClearance(0), 1500);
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

  let mounted = false;
  let navEl = null;
  function mount() {
    if (mounted || !document.body) return;
    mounted = true;
    mountBaseGuard();
    const nav = build();
    navEl = nav;
    document.addEventListener('DOMContentLoaded', paintBase, { once: true });
    document.documentElement.dataset.mnNav = activeTab;
    wireAutoHide(nav);
    wirePrefetch(nav);
    rememberInsets();
    watchLayout();
  }

  /* Mount the moment <body> exists — before the page's content has parsed and
     before the first frame — so the bar never blinks while switching apps. */
  if (document.body) {
    mount();
  } else {
    let watcher = null;
    try {
      watcher = new MutationObserver(() => {
        if (!document.body) return;
        watcher.disconnect();
        mount();
      });
      watcher.observe(document.documentElement, { childList: true });
    } catch { /* no MutationObserver: DOMContentLoaded below */ }
    document.addEventListener('DOMContentLoaded', () => {
      if (watcher) watcher.disconnect();
      mount();
    }, { once: true });
  }
})();
