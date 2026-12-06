/**
 * Items 20-25: the web runtime of the isolated renderer (service worker, cross-origin isolation,
 * host proxy, WebAssembly, workers). Almost all of it is real platform behaviour switched on by
 * the native host (IsolatedBrowserActivity: ServiceWorkerClient, COOP/COEP headers, the external
 * resource proxy, the CSP). The page side only adds two small, honest helpers:
 *
 * - `NativeKit.webRuntime.capabilities()`: what the renderer REALLY has right now
 *   (`crossOriginIsolated`, `SharedArrayBuffer`, workers, `SharedWorker`, ...). Nothing is faked:
 *   `SharedWorker` is reported, never polyfilled (Android WebView does not ship it).
 * - `NativeKit.http.fetch(input, init)`: a fetch()-shaped fallback over the existing `http`
 *   capability for requests the WebView proxy cannot see (POST/PUT/PATCH/DELETE bodies, servers
 *   without CORS). It returns a real `Response`. Only string / URLSearchParams bodies, text
 *   responses (the broker's http.request limits).
 *
 * WebSocket is never intercepted by the host (WebView gives no hook); it keeps the CSP
 * connect-src / blocked-host rules it had. Communication between two different mini apps stays
 * NativeKit messaging: BroadcastChannel / SharedWorker never cross app origins.
 */
import type { WebApiFeature } from './types';

/** True only for the host's own generated PWA worker (scripts/prepare-web.mjs), on the host origin. */
export function isStaleHostPwaWorker(registration: Pick<ServiceWorkerRegistration, 'scope' | 'active' | 'waiting' | 'installing'>, origin = location.origin): boolean {
  let scopeOrigin = '';
  try { scopeOrigin = new URL(registration.scope).origin; } catch { return false; }
  if (scopeOrigin !== origin) return false;
  const worker = registration.active ?? registration.waiting ?? registration.installing;
  if (!worker) return false;
  try { return new URL(worker.scriptURL).pathname.endsWith('/nativekit-sw.js'); } catch { return false; }
}

/** Keys of `NativeKit.webRuntime.capabilities()`, in probe order. */
export const WEB_RUNTIME_CAPABILITY_KEYS = Object.freeze([
  'serviceWorker', 'crossOriginIsolated', 'sharedArrayBuffer', 'atomics', 'webAssembly', 'worker',
  'sharedWorker', 'messageChannel', 'broadcastChannel', 'offscreenCanvas',
] as const);

export const webRuntimeFeature: WebApiFeature = {
  id: 'webRuntime',
  shims: ['NativeKit.webRuntime', 'NativeKit.http.fetch'],
  shim: String.raw`
    {
      const nk = kit();
      const isolated = () => window.crossOriginIsolated === true;
      const capabilities = () => Object.freeze({
        serviceWorker: !!(navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') && window.isSecureContext !== false,
        crossOriginIsolated: isolated(),
        sharedArrayBuffer: typeof SharedArrayBuffer === 'function' && isolated(),
        atomics: typeof Atomics === 'object' && Atomics !== null && typeof Atomics.wait === 'function',
        webAssembly: typeof WebAssembly === 'object' && WebAssembly !== null && typeof WebAssembly.compile === 'function',
        worker: typeof Worker === 'function',
        sharedWorker: typeof SharedWorker === 'function',
        messageChannel: typeof MessageChannel === 'function',
        broadcastChannel: typeof BroadcastChannel === 'function',
        offscreenCanvas: typeof OffscreenCanvas === 'function',
      });
      define(nk, 'webRuntime', Object.freeze({ capabilities }));

      const http = nk.http;
      if (http && typeof http.fetch !== 'function') {
        const headerObject = (source) => {
          const out = {};
          if (!source) return out;
          if (Array.isArray(source)) { for (const pair of source) out[String(pair[0])] = String(pair[1]); return out; }
          if (typeof source.forEach === 'function') { source.forEach((value, key) => { out[String(key)] = String(value); }); return out; }
          for (const key of Object.keys(source)) out[key] = String(source[key]);
          return out;
        };
        const hasHeader = (headers, name) => Object.keys(headers).some((key) => key.toLowerCase() === name);
        define(http, 'fetch', async (input, init) => {
          const options = init || {};
          const request = typeof Request === 'function' && input instanceof Request ? input : null;
          const url = String(request ? request.url : (input && typeof input === 'object' && 'href' in input) ? input.href : input);
          const method = String(options.method || (request ? request.method : 'GET')).toUpperCase();
          const headers = headerObject(options.headers || (request ? request.headers : undefined));
          let data;
          const body = options.body;
          if (body != null) {
            if (method === 'GET' || method === 'HEAD') throw new TypeError('Request with GET/HEAD method cannot have body.');
            if (typeof body === 'string') data = body;
            else if (typeof URLSearchParams === 'function' && body instanceof URLSearchParams) {
              data = body.toString();
              if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
            } else throw new TypeError('NativeKit.http.fetch sends string or URLSearchParams bodies; JSON.stringify objects first');
          }
          const signal = options.signal;
          if (signal && signal.aborted) throw abortReason(signal);
          let result;
          try {
            result = await call('http.request', { url, method, headers, data, responseType: 'text' });
          } catch (error) {
            if (error && (error.code === 'POLICY_DENIED' || error.code === 'PERMISSION_DENIED')) throw toDom(error);
            throw new TypeError('NativeKit.http.fetch failed: ' + ((error && error.message) || String(error)));
          }
          if (signal && signal.aborted) throw abortReason(signal);
          const raw = result && result.data;
          const text = raw == null ? '' : typeof raw === 'string' ? raw : JSON.stringify(raw);
          const upstream = Math.trunc(Number(result && result.status)) || 0;
          const status = upstream >= 200 && upstream <= 599 ? upstream : 502;
          const nullBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
          const responseInit = { status, headers: (result && result.headers) || {} };
          try { return new Response(nullBody ? null : text, responseInit); }
          catch { return new Response(nullBody ? null : text, { status }); }
        });
      }
    }`,
};
