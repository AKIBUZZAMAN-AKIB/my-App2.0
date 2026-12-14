/* ==========================================================================
   My App — shared runtime, injected at build time into every main app page.

   The uploaded apps stay byte-identical, so every cross-cutting native fix has
   to live here. Three jobs:

   1. SAFE AREA. The pages read env(safe-area-inset-*), but this build runs
      edge-to-edge with the SystemBars plugin in 'disable' mode, so env() is 0
      on every phone without a display cutout — that is why headers slid under
      the status bar. MainActivity publishes the REAL insets as
      --safe-area-inset-* CSS variables on <html>; this script rewrites the
      pages' own inline styles so those variables are used (with env() kept as
      the fallback for the plain web target).
   2. KEYBOARD. MainActivity publishes --keyboard-height and does NOT resize
      the WebView: the keyboard covers the bottom of the page like in a phone
      browser, and this script scrolls the field being typed into above it.
   3. NATIVE GLUE. Deep links (myapp://…), the hardware back button, and one
      consistent way to open an https: page in the in-app browser instead of
      the dead target="_blank" that the Android WebView silently drops.
   ========================================================================== */

(() => {
  'use strict';
  if (window.__MYAPP_RUNTIME__) return;
  window.__MYAPP_RUNTIME__ = true;
  // A hidden copy of a page that answers one agent tool request (bridge/builtin-page-tools.ts)
  // gets no bar and no native glue (back button, deep links): those belong to the visible page.
  if (window !== window.top && /[?&]nkAgentHidden=1(?:&|$)/.test(window.location.search)) return;

  const nativeKit = () => window.NativeKit;

  /* ------------------------------------------------------------------ *
   * 1. Safe area: make env(safe-area-inset-*) resolve to the real insets
   * ------------------------------------------------------------------ */

  const ENV_RE = /env\(\s*safe-area-inset-(top|right|bottom|left)\s*(?:,\s*[^()]*)?\)/g;
  const SAFE_AREA_MARKER = 'mnSafeArea';

  function rewriteStyleElement(styleEl) {
    if (!styleEl || styleEl.dataset[SAFE_AREA_MARKER] === 'true') return;
    const text = styleEl.textContent || '';
    styleEl.dataset[SAFE_AREA_MARKER] = 'true';
    if (!text.includes('safe-area-inset')) return;
    // var() resolves from the <html> inline style MainActivity writes; env() is
    // still the fallback, so the same file behaves on Android and in a browser.
    const rewritten = text.replace(
      ENV_RE,
      (_match, side) => (side === 'bottom'
        // The bottom inset has to clear the permanent bottom bar as well, so a
        // page that pads with env(safe-area-inset-bottom) ends up above it
        // instead of under it.
        ? 'var(--mn-safe-bottom, var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)))'
        : `var(--safe-area-inset-${side}, env(safe-area-inset-${side}, 0px))`),
    );
    if (rewritten !== text) styleEl.textContent = rewritten;
  }

  function rewriteAllStyleElements(root) {
    const scope = root && root.querySelectorAll ? root : document;
    scope.querySelectorAll('style').forEach(rewriteStyleElement);
    if (root && root.tagName === 'STYLE') rewriteStyleElement(root);
  }

  rewriteAllStyleElements(document);

  // Apps that inject a <style> later (dialogs, editors) get the same treatment.
  try {
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === 'STYLE') rewriteStyleElement(node);
          else if (node.querySelectorAll) rewriteAllStyleElements(node);
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  } catch { /* observation is a nicety, never a hard dependency */ }

  /* ------------------------------------------------------------------ *
   * 2. Keyboard: the keyboard COVERS the page, the field is scrolled above it
   *
   * The WebView never changes size for the keyboard (so the bottom bar and
   * every 100dvh layout stay put, like in a phone browser). The keyboard just
   * covers the bottom --keyboard-height px. When the focused field would be
   * under it, scroll the nearest scrollers; if the page cannot scroll far
   * enough (a fixed sheet, a full-screen frame), lift that layer by the missing
   * distance with `translate` and put it back when the keyboard closes.
   * ------------------------------------------------------------------ */

  const isTextField = (el) => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  const KEYBOARD_GAP = 16;     // air between the field and the keyboard, px
  const TOP_GAP = 8;           // never push the field off the top, px
  const root = document.documentElement;

  function keyboardHeight() {
    if (!root.classList.contains('nk-keyboard')) return 0;
    return parseFloat(getComputedStyle(root).getPropertyValue('--keyboard-height')) || 0;
  }

  // What was moved for the keyboard, so it can be put back exactly.
  const lifted = [];   // { el, inline, priority }

  function restoreLifted() {
    while (lifted.length) {
      const { el, inline, priority } = lifted.pop();
      if (inline) el.style.setProperty('translate', inline, priority);
      else el.style.removeProperty('translate');
    }
    if (root.dataset.nkKbPad) {
      root.style.removeProperty('padding-bottom');
      delete root.dataset.nkKbPad;
    }
  }

  function liftLayer(layer, distance) {
    const known = lifted.find((entry) => entry.el === layer);
    const base = known ? known.distance : 0;
    if (!known) {
      lifted.push({
        el: layer,
        inline: layer.style.getPropertyValue('translate'),
        priority: layer.style.getPropertyPriority('translate'),
        distance: 0,
      });
    }
    const entry = lifted.find((item) => item.el === layer);
    entry.distance = base + distance;
    // A layer the bar already lifts (data-mn-lift) keeps that lift on top.
    const bar = layer.hasAttribute('data-mn-lift') ? 'var(--mn-reserve, 0px) + ' : '0px + ';
    layer.style.setProperty('translate', `0 calc(-1 * (${bar}${entry.distance}px))`, 'important');
  }

  function revealField(field) {
    if (!isTextField(field)) return;
    const keyboard = keyboardHeight();
    if (keyboard <= 0) return;   // no keyboard over the page: the browser handles it
    const limit = window.innerHeight - keyboard - KEYBOARD_GAP;
    let rect = field.getBoundingClientRect();
    let missing = rect.bottom - limit;
    if (missing <= 0.5) return;
    // A field taller than the free space keeps its top visible.
    missing = Math.min(missing, Math.max(0, rect.top - TOP_GAP));
    if (missing <= 0.5) return;

    let fixedLayer = null;
    for (let el = field.parentElement; el && missing > 0.5; el = el.parentElement) {
      const isRoot = el === document.body || el === root;
      const style = getComputedStyle(el);
      if (!isRoot && style.position === 'fixed' && !fixedLayer) fixedLayer = el;
      const scrollsY = /(auto|scroll|overlay)/.test(style.overflowY);
      if (!isRoot && !scrollsY) continue;
      const scroller = isRoot ? document.scrollingElement : el;
      if (!scroller || scroller.scrollHeight <= scroller.clientHeight + 1) continue;
      const before = scroller.scrollTop;
      scroller.scrollTop = before + missing;
      missing -= scroller.scrollTop - before;
    }
    if (missing <= 0.5) return;

    // The page could not scroll far enough. A fixed layer (a sheet or dialog)
    // is lifted; any other page gets room at its end so it CAN scroll.
    if (fixedLayer) {
      liftLayer(fixedLayer, missing);
      return;
    }
    const scroller = document.scrollingElement;
    if (scroller) {
      root.dataset.nkKbPad = '1';
      root.style.setProperty('padding-bottom', `${keyboard}px`, 'important');
      const before = scroller.scrollTop;
      scroller.scrollTop = before + missing;
    }
  }

  let revealTimer = 0;
  function scheduleReveal(delay) {
    window.clearTimeout(revealTimer);
    revealTimer = window.setTimeout(() => {
      revealTimer = 0;
      const field = document.activeElement;
      if (keyboardHeight() > 0) revealField(field);
      else if (!isTextField(field)) restoreLifted();
    }, delay);
  }

  document.addEventListener('focusin', (event) => {
    if (!isTextField(event.target)) return;
    // The keyboard animates in after focus, and --keyboard-height is published
    // once the inset arrives: try early and again once it has settled.
    scheduleReveal(80);
    window.setTimeout(() => scheduleReveal(0), 400);
  }, true);

  document.addEventListener('focusout', () => {
    window.setTimeout(() => {
      if (!isTextField(document.activeElement)) restoreLifted();
    }, 150);
  }, true);

  // MainActivity flips the class and the --keyboard-height variable whenever
  // the keyboard opens, closes or changes height (suggestion strip, split view).
  try {
    new MutationObserver(() => {
      if (!root.classList.contains('nk-keyboard')) { restoreLifted(); return; }
      scheduleReveal(60);
    }).observe(root, { attributes: true, attributeFilter: ['class', 'style'] });
  } catch { /* optional */ }

  // Back from another app: nothing may stay lifted for a keyboard that is gone.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && keyboardHeight() <= 0) restoreLifted();
  });

  /* ------------------------------------------------------------------ *
   * 3. Native glue
   * ------------------------------------------------------------------ */

  const PAGES = Object.freeze({
    home: 'home.html',
    academic: 'academic.html',
    agent: 'agent.html',
    calendar: 'calendar.html',
    more: 'more.html',
    browser: 'browser.html',
    store: 'store.html',
    notes: 'my-note.html',
    reminder: 'reminder.html',
    habits: 'profit.html',
    shelf: 'openshelf.html',
    bluetooth: 'Bluetooth.html',
  });

  const isHttpUrl = (value) => /^https?:\/\//i.test(String(value || ''));

  /**
   * One honest path for every "open a web page" request:
   * in-app browser (agent side panel included) → share sheet → nothing, with a
   * visible message. window.open / target="_blank" are dropped by the Android
   * WebView, which is exactly the "I tapped a link and nothing happened" bug.
   */
  async function openExternalUrl(url, options = {}) {
    const kit = nativeKit();
    const browser = kit?.appBrowser;
    if (browser?.openUrl) {
      try {
        await browser.openUrl(String(url), {
          title: String(options.title || hostOf(url)),
          ...(options.pageAgent === false ? { pageAgent: false } : {}),
        });
        return { opened: 'in-app', url: String(url) };
      } catch (error) {
        const message = String(error?.message || error || '');
        // The isolated renderer refuses non-https addresses; tel:/mailto:/sms:
        // links belong to the system apps. Anything else (file:, content:,
        // another app's custom scheme) is never handed out.
        if (/^(?:tel|mailto|sms):/i.test(String(url)) && kit?.extras?.openUrl) { try { await kit.extras.openUrl(url); return { opened: 'external', url: String(url) }; } catch { /* ignore */ } }
        toastNow(`Could not open the link: ${message || 'unknown error'}`);
        return { opened: 'failed', url: String(url), reason: message };
      }
    }
    if (!kit) {
      try { window.open(String(url), '_blank', 'noopener,noreferrer'); return { opened: 'window', url: String(url) }; }
      catch { return { opened: 'failed', url: String(url) }; }
    }
    toastNow('This app version cannot open web pages.');
    return { opened: 'failed', url: String(url) };
  }

  function hostOf(url) {
    try { return new URL(String(url), location.href).hostname.replace(/^www\./, ''); } catch { return String(url).slice(0, 60); }
  }

  function toastNow(message) {
    try {
      const node = document.createElement('div');
      node.setAttribute('role', 'status');
      node.textContent = String(message);
      node.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:calc(5.5rem + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)))',
        'transform:translateX(-50%)', 'max-width:min(24rem,calc(100% - 2rem))', 'padding:0.6rem 0.9rem',
        'border-radius:0.75rem', 'background:rgba(15,23,42,0.94)', 'color:#fff', 'font:600 0.8125rem/1.35 system-ui,sans-serif',
        'z-index:2147483647', 'pointer-events:none', 'text-align:center',
      ].join(';');
      document.body.append(node);
      window.setTimeout(() => node.remove(), 3200);
    } catch { /* a missing toast must never throw inside a click handler */ }
  }

  // Links: every https: anchor in every app opens in the in-app browser. App
  // pages of this shell keep their normal navigation.
  document.addEventListener('click', (event) => {
    const link = event.target?.closest?.('a[href]');
    if (!link) return;
    const href = link.getAttribute('href') || '';
    if (!isHttpUrl(href)) return;
    try {
      const target = new URL(href, location.href);
      if (target.origin === location.origin) return;
    } catch { return; }
    event.preventDefault();
    event.stopPropagation();
    void openExternalUrl(href, { title: link.textContent?.trim().slice(0, 80) || undefined });
  }, true);

  // Deep links: myapp://agent, myapp://store … resolve to the real page.
  (async () => {
    if (window.__MN_CHILD__ || window.__MN_SHELL__) return; // the shell (host.js) owns deep links
    const app = nativeKit()?.app;
    if (!app?.onUrlOpen) return;
    try {
      await app.onUrlOpen((event) => {
        const raw = String(event?.url || '');
        const match = /^[a-z]+:\/\/([^/?#]+)/i.exec(raw);
        if (!match) return;
        const page = PAGES[match[1].toLowerCase()];
        if (!page) return;
        const query = raw.includes('?') ? raw.slice(raw.indexOf('?')) : '';
        location.href = `./${page}${query}`;
      });
    } catch { /* the listener is optional on older hosts */ }
  })();

  // Hardware back: apps may cancel it with a `myapp:back` listener; otherwise
  // the shell goes home first and only then lets the app close.
  (async () => {
    if (window.__MN_CHILD__ || window.__MN_SHELL__) return; // the shell (host.js) owns the back button
    const app = nativeKit()?.app;
    if (!app?.onBackButton) return;
    try {
      await app.onBackButton(() => {
        const cancelled = !document.dispatchEvent(new CustomEvent('myapp:back', { cancelable: true, bubbles: true }));
        if (cancelled) return;
        const file = (location.pathname.split('/').pop() || 'index.html');
        if (file !== 'home.html' && file !== 'index.html' && file !== '') {
          location.href = './home.html';
          return;
        }
        try { app.exit?.(); } catch { /* ignore */ }
      });
    } catch { /* optional */ }
  })();

  /* ------------------------------------------------------------------ *
   * 4. Native adapters for the plain web APIs the apps already use
   * ------------------------------------------------------------------ */

  function safeFileName(name, fallback = 'export.txt') {
    const cleaned = String(name || '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
    return cleaned || fallback;
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
  }

  /**
   * navigator.share → the system share sheet.
   *
   * A WebView has no navigator.share, so every app that used it silently did
   * nothing. Defining it natively (only when the browser did not provide one)
   * gives all of them the real sheet with no code change on their side.
   */
  try {
    const kit = nativeKit();
    if (!('share' in navigator) && kit?.share?.show) {
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async (data = {}) => kit.share.show({
          title: data.title ? String(data.title) : undefined,
          text: data.text ? String(data.text) : undefined,
          url: data.url ? String(data.url) : undefined,
          dialogTitle: data.title ? String(data.title) : 'Share',
        }),
      });
    }
    if (!('canShare' in navigator) && kit?.share) {
      Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    }
  } catch { /* not fatal: the page keeps its own fallback */ }

  const MIME_BY_EXT = {
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html',
    pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', zip: 'application/zip', mp3: 'audio/mpeg', mp4: 'video/mp4',
    js: 'text/javascript', py: 'text/x-python', xml: 'application/xml', ics: 'text/calendar',
  };
  function mimeFor(name, given) {
    const plain = String(given || '').split(';')[0].trim();
    if (plain && plain !== 'application/octet-stream') return plain;
    const ext = (/\.([a-z0-9]+)$/i.exec(name) || [])[1]?.toLowerCase();
    return MIME_BY_EXT[ext] || plain || 'application/octet-stream';
  }
  const isCancel = (error) => /cancel|dismiss|abort/i.test(String(error?.message || error || ''));

  /**
   * Saves bytes as a file the user can find and keep.
   *
   * 1. Android: the public Downloads folder through MediaStore
   *    (NativeKitCustom.saveToDownloads). Needs no storage permission on
   *    Android 10+, so it works whatever the user granted.
   * 2. Anywhere else, or if that fails: a private copy in the app's cache
   *    (always writable, no permission) handed to the share sheet, where the
   *    user picks "Save to Files", Drive, etc.
   *
   * The old code wrote into the public Documents folder with the filesystem
   * plugin. Scoped storage (Android 10+) refuses that whatever permission is
   * granted, and the plugin reports it as "Missing parent directory", which is
   * the "something is missing" error the downloads showed.
   * Resolves { saved, where, uri, shared } and never throws.
   */
  async function saveBytes(name, bytes, mimeType) {
    const fileName = safeFileName(name, `export-${Date.now()}.txt`);
    const mime = mimeFor(fileName, mimeType);
    const data = bytesToBase64(bytes);
    let downloadsError = null;
    const custom = window.Capacitor?.Plugins?.NativeKitCustom;
    const platform = window.Capacitor?.getPlatform?.();
    if (platform === 'android' && typeof custom?.saveToDownloads === 'function') {
      try {
        const out = await custom.saveToDownloads({ name: fileName, data, mimeType: mime, subfolder: 'MyApp' });
        return { saved: true, where: out?.path || `Download/MyApp/${fileName}`, uri: out?.uri || null, shared: false };
      } catch (error) { downloadsError = error; }
    }
    const kit = nativeKit();
    if (!kit?.filesystem?.writeFile) {
      return { saved: false, reason: downloadsError ? String(downloadsError?.message || downloadsError) : 'filesystem-unavailable' };
    }
    try {
      const path = `exports/${fileName}`;
      await kit.filesystem.writeFile({ path, directory: 'Cache', recursive: true, data });
      const saved = await kit.filesystem.getUri({ path, directory: 'Cache' });
      if (kit?.share?.show && saved?.uri) {
        try {
          await kit.share.show({ title: fileName, files: [saved.uri], dialogTitle: 'Save or share' });
          return { saved: true, where: 'share', uri: saved.uri, shared: true };
        } catch (error) {
          if (isCancel(error)) return { saved: false, cancelled: true, uri: saved.uri };
          return { saved: false, reason: String(error?.message || error), uri: saved.uri };
        }
      }
      return { saved: true, where: `app cache/${path}`, uri: saved?.uri ?? null, shared: false };
    } catch (error) {
      return { saved: false, reason: String(error?.message || error) };
    }
  }

  /**
   * <a download="…" href="blob:…"> → a real file the user can keep.
   *
   * WebView downloads without a DownloadListener are dropped on the floor, so
   * every export button in the bundled apps looked broken. Blob and data links
   * are intercepted on native targets and saved with saveBytes().
   */
  document.addEventListener('click', async (event) => {
    const link = event.target?.closest?.('a[download]');
    if (!link) return;
    const href = link.getAttribute('href') || '';
    if (!/^(blob:|data:)/i.test(href)) return;
    if (!window.Capacitor?.isNativePlatform?.()) return; // web target: the browser downloads it itself
    event.preventDefault();
    event.stopPropagation();
    const name = link.getAttribute('download') || `export-${Date.now()}.txt`;
    let bytes; let type = '';
    try {
      const response = await fetch(href);
      type = response.headers.get('content-type') || '';
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      toastNow(`Could not read the file to save: ${String(error?.message || error)}`);
      return;
    }
    const result = await saveBytes(name, bytes, type);
    if (result.saved && !result.shared) toastNow(`Saved to ${result.where}`);
    else if (!result.saved && !result.cancelled) toastNow(`Could not save the file: ${result.reason || 'unknown error'}`);
  }, true);

  /**
   * Small, honest native surface for every page: notify / share / save a file.
   * Each helper resolves with a result object and never throws, so a page can
   * show its own empty state when a capability is unavailable.
   */
  const MyApp = {
    openUrl: openExternalUrl,
    async notify({ title, body, at } = {}) {
      const kit = nativeKit();
      if (!kit?.notifications?.schedule || !title) return { scheduled: false, reason: 'notifications-unavailable' };
      try {
        const when = at ? new Date(at) : new Date(Date.now() + 1000);
        const permission = await (kit.notifications.check?.() ?? Promise.resolve({ display: 'granted' }));
        if (permission?.display === 'prompt' || permission?.display === 'prompt-with-rationale') {
          const asked = await kit.notifications.request();
          if (asked?.display !== 'granted') return { scheduled: false, reason: 'permission-denied' };
        }
        await kit.notifications.schedule([{
          id: Math.floor(Date.now() % 2_000_000_000),
          title: String(title).slice(0, 120),
          body: String(body || '').slice(0, 400),
          schedule: { at: when },
        }]);
        return { scheduled: true, at: when.toISOString() };
      } catch (error) { return { scheduled: false, reason: String(error?.message || error) }; }
    },
    async share({ title, text, url } = {}) {
      const kit = nativeKit();
      if (!kit?.share?.show) return { shared: false, reason: 'sharing-unavailable' };
      try {
        await kit.share.show({
          title: title || undefined,
          text: text || undefined,
          url: url || undefined,
          dialogTitle: title || 'Share',
        });
        return { shared: true };
      } catch (error) { return { shared: false, reason: String(error?.message || error) }; }
    },
    /**
     * Saves text as a real file (Android: Downloads/MyApp; elsewhere the
     * share sheet). Returns { saved, where, uri } and never throws.
     */
    async saveTextFile({ name, text, mimeType } = {}) {
      if (!name) return { saved: false, reason: 'name-required' };
      const result = await saveBytes(name, new TextEncoder().encode(String(text ?? '')), mimeType);
      return { ...result, path: result.where || null };
    },
    /** Same as saveTextFile for bytes (Uint8Array) or a Blob. */
    async saveFile({ name, bytes, blob, mimeType } = {}) {
      if (!name) return { saved: false, reason: 'name-required' };
      const data = blob ? new Uint8Array(await blob.arrayBuffer()) : bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
      return saveBytes(name, data, mimeType || blob?.type);
    },
  };
  try { window.MyApp = Object.freeze(MyApp); } catch { /* ignore */ }
})();
