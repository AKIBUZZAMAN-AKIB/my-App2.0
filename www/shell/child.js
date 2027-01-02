/* ==========================================================================
   My App — what a main app does when it runs as a frame of the shell.

   The shell (index.html + shell/host.js) owns the one bottom bar, the back
   button and the deep links, and keeps every app alive in its own frame. So
   this file is small:
     - a tap on a link to ANOTHER tab's page is not a navigation of this frame:
       it is handed to the shell, which just shows that (already loaded) tab;
     - the page colour is reported to the shell so the bar and the strip above
       the frame match the page;
     - a second tap on the active tab scrolls this page to the top;
     - when the shell hides this tab, CSS animations pause (runtime.css,
       .mn-tab-hidden) and playing media pauses. The frame itself stays alive
       on purpose — state, scroll and background agent work survive — but it
       stops spending battery on motion nobody can see. Media is NOT resumed
       on return: the user presses play again, like a real tab switch.
   shell/nav.js does nothing in a frame (it checks __MN_CHILD__).
   ========================================================================== */
(() => {
  'use strict';
  if (!window.__MN_CHILD__ || window.__MN_CHILD_JS__) return;
  let host = null;
  try { host = window.parent.__MYAPP_SHELL__; } catch { /* not our shell */ }
  if (!host) return;
  window.__MN_CHILD_JS__ = true;

  const mine = () => { try { return host.tabOfWindow(window); } catch { return null; } };

  const sameOriginUrl = (href) => {
    try {
      const u = new URL(href, window.location.href);
      return u.origin === window.location.origin ? u : null;
    } catch { return null; }
  };

  /* A link to a page that belongs to another tab opens that tab in the shell. */
  const handOver = (u) => {
    const me = mine();
    const target = host.tabForUrl(u);
    if (!target || target === me) return false;
    host.open(u.href);
    return true;
  };

  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const a = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!a || a.hasAttribute('download')) return;
    const t = a.getAttribute('target');
    if (t && t !== '_self') return;
    const u = sameOriginUrl(a.href);
    if (u && handOver(u)) event.preventDefault();
  }, true);

  /* location.href = './calendar.html' from script: the Navigation API sees it
     before it happens. Without that API the shell notices once the frame has
     loaded the wrong page and puts things right (host.js, onFrameLoad). */
  try {
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('navigate', (event) => {
        if (!event.cancelable || event.hashChange || event.downloadRequest !== null) return;
        if (event.navigationType !== 'push' && event.navigationType !== 'replace') return;
        const u = sameOriginUrl(event.destination && event.destination.url);
        if (u && handOver(u)) event.preventDefault();
      });
    }
  } catch { /* older WebView: host.js falls back to the load check */ }

  /* Colour of the page, for the bar, the strip above the frame and the system
     bar icons. Cheap, debounced, and only when something visible changed. */
  let timer = 0;
  const report = () => {
    timer = 0;
    try { host.report(window); } catch { /* shell gone */ }
  };
  const soon = () => { if (!timer) timer = window.setTimeout(report, 60); };
  document.addEventListener('DOMContentLoaded', () => {
    soon();
    window.setTimeout(report, 300);
    window.setTimeout(report, 1400);
    try {
      new MutationObserver(soon).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-theme', 'data-mn-edge', 'style'],
      });
    } catch { /* no observer */ }
  });
  window.addEventListener('load', () => { soon(); window.setTimeout(report, 500); });

  /* Hidden tab: pause motion and media, keep everything else alive.
     A preloaded frame starts hidden and never gets a mn:tabhide before its
     first show, so the initial state comes from document.hidden (the shell
     defines it before this script runs). */
  const setTabHidden = (hidden) => {
    try { document.documentElement.classList.toggle('mn-tab-hidden', hidden); } catch { /* no root yet */ }
    if (!hidden) return;
    try {
      document.querySelectorAll('video, audio').forEach((media) => {
        try { if (!media.paused) media.pause(); } catch { /* a media element mid-teardown */ }
      });
    } catch { /* no media in this page */ }
  };
  window.addEventListener('mn:tabhide', () => setTabHidden(true));
  window.addEventListener('mn:tabshow', () => setTabHidden(false));
  if (document.hidden) setTabHidden(true);

  /* A second tap on the active tab. */
  window.addEventListener('mn:scrolltop', () => {
    try {
      const el = document.scrollingElement || document.documentElement;
      el.scrollTo({ top: 0, behavior: 'smooth' });
      document.querySelectorAll('main, [data-scroll], .scroll, [class*="overflow-y"]').forEach((node) => {
        if (node.scrollTop > 0) node.scrollTo({ top: 0, behavior: 'smooth' });
      });
    } catch { /* nothing to scroll */ }
  });
})();
