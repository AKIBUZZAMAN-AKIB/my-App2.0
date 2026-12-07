/**
 * Item 11: Clipboard read (navigator.clipboard.readText(), navigator.clipboard.read()).
 *
 * The real read is tried first (WebView rejects it with NotAllowedError: it has no clipboard
 * permission delegate); only that error falls back to the host, which reads the primary clip
 * with ClipboardManager in the host process. User activation and document focus are required.
 */
import { requireSession, webPlatformPlugin, type WebApiFeature } from './types';

export const clipboardReadFeature: WebApiFeature = {
  id: 'clipboardRead',
  shims: ['navigator.clipboard.readText', 'navigator.clipboard.read', 'ClipboardItem'],
  methods: () => ({
    'clipboardRead.read': {
      capability: 'clipboardRead',
      run: async (context) => {
        requireSession(context);
        const result: any = await webPlatformPlugin().clipboardRead();
        const out: { text?: string; html?: string } = {};
        if (typeof result?.text === 'string') out.text = result.text;
        if (typeof result?.html === 'string') out.html = result.html;
        return out;
      },
    },
  }),
  shim: String.raw`
    {
      const clipboard = navigator.clipboard || null;
      const clipProto = clipboard ? Object.getPrototypeOf(clipboard) : null;
      const realReadText = clipProto && typeof clipProto.readText === 'function' ? clipProto.readText : null;
      const realRead = clipProto && typeof clipProto.read === 'function' ? clipProto.read : null;
      permission('clipboard-read', 'clipboardRead', 'clipboardRead.read');
      let ClipboardItemClass = typeof window.ClipboardItem === 'function' ? window.ClipboardItem : null;
      if (!ClipboardItemClass) {
        class ClipboardItem {
          constructor(items, options = {}) {
            if (!items || typeof items !== 'object') throw new TypeError("Failed to construct 'ClipboardItem': 1 argument required.");
            const entries = Object.entries(items);
            if (!entries.length) throw new TypeError("Failed to construct 'ClipboardItem': Empty dictionary argument");
            this.__items = new Map(entries.map(([type, value]) => [String(type).toLowerCase(), value]));
            this.__presentation = options && options.presentationStyle ? String(options.presentationStyle) : 'unspecified';
          }
          get types() { return Object.freeze(Array.from(this.__items.keys())); }
          get presentationStyle() { return this.__presentation; }
          getType(type) {
            const key = String(type).toLowerCase();
            if (!this.__items.has(key)) return Promise.reject(dom('NotFoundError', "The type was not found"));
            return Promise.resolve(this.__items.get(key)).then((value) => value instanceof Blob ? value : new Blob([String(value)], { type: key }));
          }
          static supports(type) { return ['text/plain', 'text/html', 'image/png'].includes(String(type).toLowerCase()); }
        }
        ClipboardItemClass = ClipboardItem;
        define(window, 'ClipboardItem', ClipboardItem);
      }
      const viaHost = async () => {
        if (!isTop()) throw dom('NotAllowedError', 'Clipboard read is only available to the top-level document');
        if (typeof document.hasFocus === 'function' && !document.hasFocus()) throw dom('NotAllowedError', 'Document is not focused.');
        requireActivation('navigator.clipboard.read()');
        return callDom('clipboardRead.read', [], 'NotAllowedError');
      };
      const readText = function readText() {
        const self = this;
        return Promise.resolve().then(async () => {
          if (realReadText) {
            try { return await realReadText.call(self); } catch (error) { if (!error || error.name !== 'NotAllowedError') throw error; }
          }
          const clip = (await viaHost()) || {};
          return typeof clip.text === 'string' ? clip.text : '';
        });
      };
      const read = function read() {
        const self = this;
        return Promise.resolve().then(async () => {
          if (realRead) {
            try { return await realRead.call(self); } catch (error) { if (!error || error.name !== 'NotAllowedError') throw error; }
          }
          const clip = (await viaHost()) || {};
          const parts = {};
          if (typeof clip.text === 'string') parts['text/plain'] = new Blob([clip.text], { type: 'text/plain' });
          if (typeof clip.html === 'string') parts['text/html'] = new Blob([clip.html], { type: 'text/html' });
          return Object.keys(parts).length ? [new ClipboardItemClass(parts)] : [];
        });
      };
      if (clipProto) {
        define(clipProto, 'readText', readText);
        define(clipProto, 'read', read);
      } else {
        const shimClipboard = Object.create(EventTarget.prototype);
        define(shimClipboard, 'readText', readText);
        define(shimClipboard, 'read', read);
        define(shimClipboard, 'writeText', (text) => Promise.reject(dom('NotAllowedError', 'Clipboard write is not available')));
        getter(Navigator.prototype, 'clipboard', () => shimClipboard);
      }
    }`,
};
