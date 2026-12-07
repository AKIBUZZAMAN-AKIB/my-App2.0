/**
 * Item 15: Picture-in-Picture (HTMLVideoElement.requestPictureInPicture(),
 * document.exitPictureInPicture(), document.pictureInPictureElement / Enabled,
 * PictureInPictureWindow, enterpictureinpicture / leavepictureinpicture).
 *
 * Host side: enterPictureInPictureMode on the session's slot activity (slot control
 * `pip.enter`, aspect ratio from the video); the page shows the video full-window while the
 * slot is in PiP. The slot reports `pip.changed` (user closed / expanded the PiP window), which
 * the page hears as the `pictureInPicture.changes` handle event.
 */
import { onSlotEvent, requireSession, slotControl, type WebApiEmit, type WebApiFeature } from './types';

const listenersBySession = new Map<string, Set<WebApiEmit>>();
const activeSessions = new Set<string>();

onSlotEvent('pip.changed', (sessionId, data) => {
  const active = data?.active === true;
  if (active) activeSessions.add(sessionId); else activeSessions.delete(sessionId);
  for (const emit of listenersBySession.get(sessionId) ?? []) emit({ type: 'changed', active });
});

export const pictureInPictureFeature: WebApiFeature = {
  id: 'pictureInPicture',
  shims: ['HTMLVideoElement.prototype.requestPictureInPicture', 'document.exitPictureInPicture', 'document.pictureInPictureElement', 'document.pictureInPictureEnabled', 'PictureInPictureWindow', 'PictureInPictureEvent'],
  methods: () => ({
    'pictureInPicture.enter': {
      capability: 'pictureInPicture',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const width = Math.max(1, Math.min(10_000, Math.trunc(Number(options?.width) || 16)));
        const height = Math.max(1, Math.min(10_000, Math.trunc(Number(options?.height) || 9)));
        await slotControl(session, 'pip.enter', { width, height });
        return { width, height };
      },
    },
    'pictureInPicture.exit': {
      capability: 'pictureInPicture',
      run: async (context) => {
        const session = requireSession(context);
        await slotControl(session, 'pip.exit');
        return {};
      },
    },
  }),
  listeners: (_nativeKit, session, emit) => ({
    'pictureInPicture.changes': {
      capability: 'pictureInPicture',
      setup: () => {
        const set = listenersBySession.get(session.id) ?? new Set<WebApiEmit>();
        set.add(emit);
        listenersBySession.set(session.id, set);
        return { remove: () => { set.delete(emit); if (!set.size) listenersBySession.delete(session.id); } };
      },
    },
  }),
  release: (session) => { listenersBySession.delete(session.id); activeSessions.delete(session.id); },
  shim: String.raw`
    if (typeof HTMLVideoElement !== 'undefined') {
      const realRequest = typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function' && document.pictureInPictureEnabled === true ? HTMLVideoElement.prototype.requestPictureInPicture : null;
      if (!realRequest) {
        const KEY = {};
        let element = null;
        let pipWindow = null;
        let saved = null;
        let subscription = null;
        class PictureInPictureWindow extends EventTarget {
          constructor(key, width, height) { super(); if (key !== KEY) throw new TypeError('Illegal constructor'); this.__w = width; this.__h = height; this.onresize = null; }
          get width() { return this.__w; }
          get height() { return this.__h; }
        }
        class PictureInPictureEvent extends Event {
          constructor(type, init) {
            super(type, init);
            if (!init || !(init.pictureInPictureWindow instanceof PictureInPictureWindow)) throw new TypeError("Failed to construct 'PictureInPictureEvent': required member pictureInPictureWindow is undefined.");
            define(this, 'pictureInPictureWindow', init.pictureInPictureWindow);
          }
        }
        const STYLE = 'position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;margin:0!important;z-index:2147483647!important;background:#000!important;object-fit:contain!important;';
        const showFull = (video) => { saved = video.getAttribute('style'); video.setAttribute('style', (saved ? saved + ';' : '') + STYLE); };
        const restore = (video) => { if (saved == null) video.removeAttribute('style'); else video.setAttribute('style', saved); saved = null; };
        const leave = () => {
          const video = element;
          const win = pipWindow;
          if (!video) return;
          element = null;
          pipWindow = null;
          restore(video);
          video.dispatchEvent(new PictureInPictureEvent('leavepictureinpicture', { bubbles: true, pictureInPictureWindow: win }));
        };
        const ensureSubscription = () => {
          if (subscription) return;
          subscription = Promise.resolve().then(() => kit().subscribe('pictureInPicture.changes', (event) => {
            if (event && event.type === 'changed' && event.active === false) leave();
          })).catch(() => { subscription = null; });
        };
        define(HTMLVideoElement.prototype, 'requestPictureInPicture', function requestPictureInPicture() {
          const video = this;
          return Promise.resolve().then(async () => {
            if (!(video instanceof HTMLVideoElement)) throw new TypeError('Illegal invocation');
            if (video.readyState === 0) throw dom('InvalidStateError', 'Metadata for the video element are not loaded yet.');
            if (video.disablePictureInPicture || video.hasAttribute('disablepictureinpicture')) throw dom('InvalidStateError', 'disablePictureInPicture attribute is present.');
            if (element === video && pipWindow) return pipWindow;
            requireActivation('requestPictureInPicture()');
            const width = video.videoWidth || 16;
            const height = video.videoHeight || 9;
            ensureSubscription();
            if (element && element !== video) leave();
            await callDom('pictureInPicture.enter', [{ width, height }], 'NotSupportedError');
            element = video;
            pipWindow = new PictureInPictureWindow(KEY, width, height);
            showFull(video);
            video.dispatchEvent(new PictureInPictureEvent('enterpictureinpicture', { bubbles: true, pictureInPictureWindow: pipWindow }));
            return pipWindow;
          });
        });
        getter(HTMLVideoElement.prototype, 'disablePictureInPicture', function () { return this.hasAttribute('disablepictureinpicture'); });
        try {
          const desc = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, 'disablePictureInPicture');
          Object.defineProperty(HTMLVideoElement.prototype, 'disablePictureInPicture', { get: desc.get, set(value) { if (value) this.setAttribute('disablepictureinpicture', ''); else this.removeAttribute('disablepictureinpicture'); }, configurable: true, enumerable: true });
        } catch {}
        define(Document.prototype, 'exitPictureInPicture', function exitPictureInPicture() {
          return Promise.resolve().then(async () => {
            if (!element) throw dom('InvalidStateError', 'There is no Picture-in-Picture element in this document.');
            await callDom('pictureInPicture.exit', [], 'InvalidStateError');
            leave();
          });
        });
        getter(Document.prototype, 'pictureInPictureElement', () => element);
        getter(Document.prototype, 'pictureInPictureEnabled', () => isTop());
        define(window, 'PictureInPictureWindow', PictureInPictureWindow);
        define(window, 'PictureInPictureEvent', PictureInPictureEvent);
      }
    }`,
};
