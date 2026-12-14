/* ==========================================================================
   My App — first-paint colour.

   This is the first script the shell injects, and it runs while the document is
   still parsing: it repaints the canvas in the colour the previous page was
   using, so switching apps never flashes a white (or black) frame before the
   new page has drawn itself. shell/nav.js stores the value.

   It also tells the native shell, before the first frame, whether this page
   draws under the status bar itself (<meta name="nk-edge-to-edge" content="on">)
   or is placed below it, which is the default for every page.
   ========================================================================== */

(() => {
  'use strict';

  /* ------------------------------------------------------------------------
     SHELL ROUTING. Every main app now lives as a kept-alive frame inside the
     persistent shell page (index.html, shell/host.js), which owns the single
     bottom bar. Two cases are settled here, before anything else runs:
       - this page IS such a frame (its parent is the shell): register with the shell, which hands over
         the insets, the visibility state and the page colour, and stop;
       - this page was opened on its own (an old shortcut, a cold deep link):
         send it into the shell, which opens the right tab.
     `?shell=off` switches the shell off for this session only
     (sessionStorage): every page is then a normal top-level page with its
     own bar, and the next launch is back in the shell. It used to persist
     in localStorage with no UI to undo it, so one link trapped the user.
     ------------------------------------------------------------------------ */
  const MAIN_PAGES = /^(home|academic|agent|calendar|more|browser|Bluetooth|my-note|openshelf|reminder|store|profit)\.html$/;
  let shellApi = null;
  let hiddenFrame = false;
  try {
    hiddenFrame = window !== window.top && /[?&]nkAgentHidden=1(?:&|$)/.test(window.location.search);
    if (window !== window.top && window.parent.__MYAPP_SHELL__) { shellApi = window.parent.__MYAPP_SHELL__; window.__MN_CHILD__ = true; }
  } catch { /* cross-origin parent: not our shell */ }
  try {
    window.localStorage.removeItem('mn:shell'); // legacy persistent flag: drop it
    // sessionStorage can be missing/blocked in some WebViews: shell routing
    // must still work then (shell simply stays on).
    let ss = null;
    try { ss = window.sessionStorage; } catch { ss = null; }
    if (ss && /[?&]shell=off(?:&|$)/.test(window.location.search)) ss.setItem('mn:shell', 'off');
    if (ss && /[?&]shell=on(?:&|$)/.test(window.location.search)) ss.removeItem('mn:shell');
    const shellOff = !!ss && ss.getItem('mn:shell') === 'off';
    const file = window.location.pathname.split('/').pop() || '';
    if (!shellApi && !hiddenFrame && !shellOff && window === window.top && MAIN_PAGES.test(file)) {
      window.__MN_REDIRECTING__ = true;
      window.location.replace('./index.html?go=' + encodeURIComponent('./' + file + window.location.search + window.location.hash));
      return;
    }
  } catch { /* plain navigation continues */ }
  if (shellApi) {
    const root = document.documentElement;
    root.dataset.mnEmbedded = 'true';
    root.dataset.mnShellChild = 'true';
    try {
      const meta = document.querySelector('meta[name="nk-edge-to-edge"]');
      const edge = !!meta && !/^(off|false|no|0)$/i.test((meta.getAttribute('content') || '').trim());
      if (edge) root.dataset.mnEdge = 'true';
      const info = shellApi.attach(window, { edge }) || {};
      if (info.color) {
        root.style.backgroundColor = info.color;
        root.style.setProperty('--mn-page-color', info.color);
      }
    } catch { /* the shell is gone: the page keeps its own defaults */ }
    return;
  }

  try {
    const meta = document.querySelector('meta[name="nk-edge-to-edge"]');
    const edge = !!meta && !/^(off|false|no|0)$/i.test((meta.getAttribute('content') || '').trim());
    window.NativeKitImmersive?.setEdgeToEdge?.(edge);

    /* THE STATUS BAR INSET IS APPLIED EXACTLY ONCE.
       On the phone MainActivity places the WebView below the status bar, so the
       page itself must add 0 at the top. MainActivity publishes that 0 only after
       the page has loaded; until then every page that read
       env(safe-area-inset-top) (or an unset variable) could add the inset a
       second time. Settle it here, before the first frame:
         - inside a frame (an embedded mini app): 0, the host page owns the inset;
         - a normal page in the native shell: 0, the WebView is already below it;
         - an edge-to-edge page (Home): the last real value, until native
           overwrites it with the live one. */
    const root = document.documentElement;
    const native = !!window.NativeKitImmersive;
    let embedded = false;
    try { embedded = window.parent !== window; } catch { embedded = true; }
    if (embedded) root.dataset.mnEmbedded = 'true';
    if (embedded || (native && !edge)) {
      root.style.setProperty('--safe-area-inset-top', '0px');
    } else if (native && edge) {
      const top = window.localStorage.getItem('mn:inset-top');
      if (top && /^\d+(\.\d+)?px$/.test(top)) root.style.setProperty('--safe-area-inset-top', top);
    }
    if (edge) root.dataset.mnEdge = 'true';
  } catch { /* plain web target: no native shell */ }
  try {
    // The bottom inset the native shell published last time. It is only pushed
    // after the page has loaded, so without this the bar (and the room the apps
    // keep for it) starts at the very bottom and then jumps up by the height of
    // the phone's own buttons. MainActivity overwrites it with the live value.
    const root = document.documentElement;
    const inset = window.localStorage.getItem('mn:inset-bottom');
    if (inset && /^\d+(\.\d+)?px$/.test(inset) && !root.style.getPropertyValue('--safe-area-inset-bottom')) {
      root.style.setProperty('--safe-area-inset-bottom', inset);
      root.dataset.mnInsetCached = inset;
    }
  } catch { /* no storage: env() and the native value are used */ }
  try {
    const color = window.localStorage.getItem('mn:color');
    if (!color) return;
    const root = document.documentElement;
    root.style.backgroundColor = color;
    root.style.setProperty('--mn-page-color', color);
  } catch { /* private mode or no storage: the page's own colour is used */ }
})();
