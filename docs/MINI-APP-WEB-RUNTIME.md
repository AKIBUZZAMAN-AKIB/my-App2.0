# Mini-app web runtime: service worker, cross-origin isolation, host proxy, WASM, workers

WEB_API_TODO.md items 20-25. Everything here is about the **isolated renderer**
(`IsolatedBrowserActivity` on Android, `https://<app>.nativekit.app`). The opaque-origin iframe
fallback (web / dev builds) and **UI artifacts are unchanged**: artifacts stay as locked down as
before, and the iframe runtime only gains `'wasm-unsafe-eval'`.

## Summary

| Feature | Android isolated renderer | iOS isolated renderer | iframe fallback |
| --- | --- | --- | --- |
| Service worker (fetch, Cache Storage, offline) | yes, routed from the bundle | **no** | no |
| `crossOriginIsolated`, `SharedArrayBuffer`, `Atomics` | yes (COOP + COEP from the host) | no | no |
| External images / fonts / media without CORS/CORP | yes, host proxy | WebView default | CSP only |
| External scripts | only the app's allowed hosts | unchanged (blocked) | unchanged (blocked) |
| WebAssembly compile | yes (`'wasm-unsafe-eval'`) | yes | yes |
| WASM threads | yes (shared memory) | no (not isolated) | no |
| Dedicated Worker (classic, module, blob), MessageChannel, BroadcastChannel, transferables, OffscreenCanvas | yes | WebKit's support | opaque origin limits |
| SharedWorker | reported only, never faked | reported only | reported only |
| Push, Background Sync, Periodic Sync, Background Fetch | no (not in WebView): use `NativeKit.webPush` / `NativeKit.backgroundSync` | same | same |

`NativeKit.webRuntime.capabilities()` returns what the current renderer really has:
`serviceWorker`, `crossOriginIsolated`, `sharedArrayBuffer`, `atomics`, `webAssembly`, `worker`,
`sharedWorker`, `messageChannel`, `broadcastChannel`, `offscreenCanvas`.

## 20. Service worker

- The host bridge (`bridge/nativekit.ts`) no longer unregisters every service worker on native.
  It only retires the host's own generated PWA worker (`nativekit-sw.js` on the host origin).
- `IsolatedBrowserActivity` installs a `ServiceWorkerClient` on the WebView's
  `ServiceWorkerController` (the profile's controller when the app has its own profile). `sw.js`,
  `importScripts()` and every `fetch()` of the worker go through the same `routeRequest()` as the
  page: app files from the bundle (with the CSP and COOP/COEP headers), external GET
  subresources through the host proxy, everything else under the app's network mode.
  A worker's navigation fetch gets the same SPA entry fallback as the page.
- When the client cannot be installed for the WebView's profile, `register()` rejects with
  `NotSupportedError` (a document-start script), so a worker can never be fetched from the real
  network outside the host policy.
- The worker's scope is the app's own origin. Cache Storage is per app (the app's own
  profile / origin).
- Not available: `PushManager`, Background Sync, Periodic Background Sync, Background Fetch.
  WebView has none of them. `NativeKit.webPush` and `NativeKit.backgroundSync` keep working as
  before (NativeKit events, no service worker wake-up).
- **iOS: not supported.** WKWebView only runs service workers for App-Bound Domains, which the
  isolated renderer does not use, and its bundle is served by a scheme handler that has no
  service-worker hook. The probe row reports it as failed.

## 21. COOP + COEP (set by the host)

Every app file the host serves carries, next to the CSP:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Resource-Policy: same-origin
```

No server is involved. Result: `crossOriginIsolated === true`, `SharedArrayBuffer` and
`Atomics.wait` (in workers) are enabled.

Why `require-corp` and not `credentialless`: every external GET subresource reaches the page
through the host proxy, which adds `Cross-Origin-Resource-Policy: cross-origin` and CORS headers
itself, so `require-corp` loses nothing. `credentialless` would only help for resources the host
cannot see, it does not make a response readable, and it is not supported by every WebView
version the app runs on, while `require-corp` is. Side effect to know: a cross-origin `<iframe>`
(full network mode only) loads only when that site sends COEP/CORP itself; frame documents are
not proxied.

## 22. Host proxy for external resources

`ExternalResourceProxy` (Android) handles every external `GET` subresource of the page and of its
workers (not frame documents, not request bodies):

- fetched from the device **without cookies** (no cookie handler, no `Cookie`, `Origin`,
  `Referer` or `Sec-*` header forwarded; server `Set-Cookie` is dropped);
- answered with `Access-Control-Allow-Origin: <app origin>`, `Access-Control-Allow-Credentials`,
  `Cross-Origin-Resource-Policy: cross-origin`, `X-Content-Type-Options: nosniff`;
- redirects followed by the host (max 5), every hop https and not on the user's blocked list.

What may load (page CSP and proxy agree, so allowed things produce no CSP errors):

| Mode | images, fonts, media | scripts | fetch / XHR |
| --- | --- | --- | --- |
| `sandboxed` | app bundle only | app bundle only | app bundle only |
| `hosts` | any `https:` origin | allowed hosts only | allowed hosts only |
| `full` | any `https:` origin | allowed hosts only | any `https:` |

The proxy also checks the response: a JavaScript MIME type from a host outside the allowed
hosts is refused (403), and in `hosts` mode a host outside the allowed hosts may only return
image / font / audio / video / media-manifest / octet-stream types.

Limits (documented, not implemented):

- **Request bodies** (POST/PUT/PATCH/DELETE): `shouldInterceptRequest` never sees a body, so
  these go to the network directly and need the server's own CORS. Use
  `NativeKit.http.fetch(url, init)`: a `fetch()`-shaped call over the `http` capability that
  returns a real `Response` (string or `URLSearchParams` bodies, text responses).
- **Preflighted GETs** (custom headers such as `Authorization`): the WebView may send the
  preflight itself; if the server does not answer it, use `NativeKit.http.fetch`.
- **WebSocket** is never intercepted (WebView gives no hook). It keeps the CSP `connect-src`
  and blocked-host rules.
- Proxied responses are not stored in the WebView HTTP cache; use Cache Storage from the
  service worker for offline copies.

## 23. WebAssembly

The mini-app CSP has `'wasm-unsafe-eval'` (never `'unsafe-eval'`) on Android, iOS and the iframe
fallback, so `WebAssembly.compile` / `instantiate` work. With cross-origin isolation, a shared
`WebAssembly.Memory` can be posted to workers: WASM threads work on Android. Artifact mode is
unchanged (no `'wasm-unsafe-eval'`).

## 24. Workers and communication

The CSP keeps `worker-src 'self' blob:` and `script-src ... blob:`, so classic, module
(`{ type: 'module' }`, static imports from the bundle) and blob workers start without CSP errors.
MessageChannel / MessagePort between workers, BroadcastChannel (same app origin only),
transferables (ArrayBuffer, MessagePort, OffscreenCanvas) and OffscreenCanvas in a worker are
plain platform features and work. **SharedWorker** is not shipped by Android WebView; it is
reported by `NativeKit.webRuntime.capabilities().sharedWorker` and by the probe, never faked.
Communication between two different mini apps stays NativeKit messaging (BroadcastChannel and
workers never cross app origins).

## 25. Probe

`examples/web-api-probe` has runtime rows that really run each feature: Worker (classic, module,
blob), SharedWorker, MessageChannel worker-to-worker, BroadcastChannel, transferables,
OffscreenCanvas, crossOriginIsolated, SharedArrayBuffer, Atomics.wait in a worker, WASM compile,
WASM thread, SW register. Each row reports `works` or `failed: <reason>`.
