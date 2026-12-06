/**
 * Standard web APIs that Android WebView does not ship (Chrome does), rebuilt under their
 * standard names on top of the brokered NativeKit object. Injected right after the mini-app
 * bootstrap (document start, via addDocumentStartJavaScript in isolated slots), and only for
 * APIs the WebView is missing: a real implementation always wins.
 *
 * Every call goes through NativeKit, so it passes the same broker -> MiniAppPolicyGate ->
 * per-app policy -> host trusted prompt path as any other native method:
 * - Notification          -> notifications.request / notifications.schedule / notifications.cancel (capability: notifications)
 * - navigator.share/canShare -> share.show (capability: sharing). Text and http(s) URLs only; files are rejected.
 * - navigator.vibrate     -> haptics.vibrate (capability: haptics), only when WebView lacks it.
 *
 * Not shimmed (no host backing, or not possible in a WebView): Push API / service-worker
 * notifications, Web Bluetooth, WebUSB, Web Serial, WebHID, Web NFC, Badging, Contact Picker,
 * Screen Wake Lock, Web Payments, Web Install, Background Sync. See WEB_API_SHIM_SKIPPED.
 */

import { WEB_API_FEATURE_SHIMS, webApiFeatureShimSource } from './web-api';

export const WEB_API_SHIMS: readonly string[] = Object.freeze(['Notification', 'navigator.share', 'navigator.canShare', 'navigator.vibrate', ...WEB_API_FEATURE_SHIMS]);

export const WEB_API_SHIM_SKIPPED: Readonly<Record<string, string>> = Object.freeze({
  'PushManager': 'Needs a push service and service-worker wake-up that WebView does not provide; no host push backend.',
  'navigator.bluetooth': 'Web Bluetooth is not available in WebView; a native bridge would need its own device chooser and pairing UI.',
  'navigator.usb': 'WebUSB is not available in WebView; no host USB plugin.',
  'navigator.serial': 'Web Serial is not available on Android.',
  'navigator.hid': 'WebHID is not available on Android.',
  'NDEFReader': 'Web NFC is not available in WebView; no host NFC plugin.',
  'navigator.setAppBadge': 'Badging has no host plugin (launcher badges are per app, not per mini app).',
  'navigator.contacts': 'Contact Picker has no host plugin and would expose personal data; needs its own capability first.',
  'navigator.wakeLock': 'Screen Wake Lock has no host plugin (needs FLAG_KEEP_SCREEN_ON in the slot, a separate capability).',
  'PaymentRequest': 'Web Payments needs a payment app integration; not offered to mini apps.',
});

/** Source of the shim script. It must run after the bootstrap that defines window.NativeKit. */
export function webApiShimSource(): string {
  return `(() => {
    'use strict';
    const kit = () => window.NativeKit;
    const dom = (name, message) => { try { return new DOMException(message, name); } catch { return Object.assign(new Error(message), { name }); } };
    const define = (owner, key, value) => { try { Object.defineProperty(owner, key, { value, configurable: true, writable: true, enumerable: false }); } catch {} };

    if (typeof window.Notification === 'undefined') {
      let permission = 'default';
      let sequence = 0;
      const mapDisplay = (value) => value === 'granted' ? 'granted' : value === 'denied' ? 'denied' : 'default';
      class Notification extends EventTarget {
        static get permission() { return permission; }
        static get maxActions() { return 0; }
        static requestPermission(callback) {
          const result = Promise.resolve().then(() => kit().notifications.request())
            .then((record) => { permission = mapDisplay(record && record.display); return permission; })
            .catch(() => { permission = 'denied'; return permission; });
          if (typeof callback === 'function') result.then(callback);
          return result;
        }
        constructor(title, options = {}) {
          super();
          if (arguments.length === 0) throw new TypeError("Failed to construct 'Notification': 1 argument required.");
          const tag = options.tag == null ? '' : String(options.tag).slice(0, 64);
          define(this, 'title', String(title));
          define(this, 'body', options.body == null ? '' : String(options.body));
          define(this, 'tag', tag);
          define(this, 'data', options.data === undefined ? null : options.data);
          define(this, 'icon', options.icon == null ? '' : String(options.icon));
          define(this, 'silent', options.silent === true);
          this.onshow = null; this.onerror = null; this.onclick = null; this.onclose = null;
          const id = tag ? 'web-tag-' + tag : 'web-' + Date.now().toString(36) + '-' + (++sequence);
          define(this, '__nativeKitId', id);
          const fire = (type) => { const event = new Event(type); const handler = this['on' + type]; if (typeof handler === 'function') { try { handler.call(this, event); } catch {} } this.dispatchEvent(event); };
          if (permission !== 'granted') { queueMicrotask(() => fire('error')); return; }
          Promise.resolve().then(() => kit().notifications.schedule([{ id, title: this.title.slice(0, 200) || ' ', body: this.body.slice(0, 2000) || ' ', sound: this.silent ? undefined : 'default' }]))
            .then(() => fire('show'), () => fire('error'));
        }
        close() { const id = this.__nativeKitId; Promise.resolve().then(() => kit().notifications.cancel([id])).catch(() => {}); queueMicrotask(() => { const event = new Event('close'); if (typeof this.onclose === 'function') { try { this.onclose(event); } catch {} } this.dispatchEvent(event); }); }
      }
      define(window, 'Notification', Notification);
      const permissions = navigator.permissions;
      if (permissions && typeof permissions.query === 'function') {
        const query = permissions.query.bind(permissions);
        define(permissions, 'query', (descriptor) => descriptor && descriptor.name === 'notifications'
          ? Promise.resolve({ name: 'notifications', state: permission === 'default' ? 'prompt' : permission, onchange: null, addEventListener() {}, removeEventListener() {} })
          : query(descriptor));
      }
    }

    if (typeof navigator.share !== 'function') {
      const shareable = (data) => {
        if (!data || typeof data !== 'object') return null;
        if (Array.isArray(data.files) && data.files.length) return null;
        const out = {};
        if (data.title != null) out.title = String(data.title);
        if (data.text != null) out.text = String(data.text);
        if (data.url != null) {
          let url;
          try { url = new URL(String(data.url), location.href); } catch { return null; }
          if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
          out.url = url.href;
        }
        return Object.keys(out).length ? out : null;
      };
      let sharing = false;
      define(Navigator.prototype, 'canShare', function canShare(data) { return shareable(data) !== null; });
      define(Navigator.prototype, 'share', function share(data) {
        const payload = shareable(data);
        if (!payload) return Promise.reject(new TypeError(data && Array.isArray(data.files) && data.files.length ? 'Sharing files is not supported in mini apps' : 'Invalid share data'));
        if (navigator.userActivation && !navigator.userActivation.isActive) return Promise.reject(dom('NotAllowedError', 'navigator.share() requires a user gesture'));
        if (sharing) return Promise.reject(dom('InvalidStateError', 'A share is already in progress'));
        sharing = true;
        return Promise.resolve().then(() => kit().share.show(payload)).then(
          (result) => { sharing = false; if (result && result.completed === false) throw dom('AbortError', 'Share canceled'); return undefined; },
          (error) => { sharing = false; if (error && error.name === 'AbortError') throw error; throw dom('NotAllowedError', (error && error.message) || 'Share was not allowed'); });
      });
    }

    if (typeof navigator.vibrate !== 'function') {
      define(Navigator.prototype, 'vibrate', function vibrate(pattern) {
        const list = Array.isArray(pattern) ? pattern : [pattern];
        let total = 0;
        for (let i = 0; i < list.length; i += 2) total += Math.max(0, Number(list[i]) || 0);
        if (total > 0) Promise.resolve().then(() => kit().haptics.vibrate({ duration: Math.min(total, 10000) })).catch(() => {});
        return true;
      });
    }
  })();
(() => {
  'use strict';
${webApiFeatureShimSource()}
})();`;
}
