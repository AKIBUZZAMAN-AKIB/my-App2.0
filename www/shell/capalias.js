/* Runs before the native bridge. Inside a frame of the persistent shell, plugin answers
   from Android arrive on the TOP window's Capacitor object, so the frame must use that
   same object (same origin) instead of making its own. Does nothing anywhere else. */
try {
  if (window !== window.top && window.parent.__MYAPP_SHELL__) {
    window.__MN_CHILD__ = true;
    if (window.parent.Capacitor) window.Capacitor = window.parent.Capacitor;
  }
} catch (e) { /* cross-origin parent: not our shell */ }
