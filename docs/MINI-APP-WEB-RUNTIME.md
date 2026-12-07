# Mini-app web runtime: service worker, cross-origin isolation, host proxy, WASM, workers

WEB_API_TODO.md items 20-31. Everything here is about the **isolated renderer**
(`IsolatedBrowserActivity` on Android, `https://<app>.nativekit.app`). The opaque-origin iframe
fallback (web / dev builds) and **UI artifacts are unchanged**: artifacts stay as locked down as
before, and the iframe runtime only gains `'wasm-unsafe-eval'`.

## Summary

| Feature | Android isolated renderer | iOS isolated renderer | iframe fallback |
| --- | --- | --- | --- |
| Service worker (fetch, Cache Storage, offline) | yes, routed from the bundle | **no** | no |
| COOP + COEP | **opt-in per app** (`crossOriginIsolated: true`); default none | none | none |
| `crossOriginIsolated`, `SharedArrayBuffer` | only when opted in **and** the WebView isolates (Android WebView does not today, see 21) | no | no |
| Popup login (OAuth `window.open` with `window.opener`) | yes (user gesture, `full` / `hosts` mode) | yes (user gesture, `full` / `hosts` mode, see 27) | no |
| External images / fonts / media | browser-like; host proxy only where needed (22) | WebView default | CSP only |
| External scripts | only the app's allowed hosts | unchanged (blocked) | unchanged (blocked) |
| WebAssembly compile | yes (`'wasm-unsafe-eval'`) | yes | yes |
| WASM threads | only with isolation (opt-in + a WebView that isolates) | no (not isolated) | no |
| Dedicated Worker (classic, module, blob), MessageChannel, BroadcastChannel, transferables, OffscreenCanvas | yes | WebKit's support | opaque origin limits |
| SharedWorker | reported only, never faked | reported only | reported only |
| Push, Background Sync, Periodic Sync, Background Fetch | no (not in WebView): use `NativeKit.webPush` / `NativeKit.backgroundSync` | same | same |

`NativeKit.webRuntime.capabilities()` returns what the current renderer really has:
`serviceWorker`, `crossOriginIsolated`, `crossOriginIsolation`, `sharedArrayBuffer`, `atomics`,
`webAssembly`, `worker`, `sharedWorker`, `messageChannel`, `broadcastChannel`, `offscreenCanvas`.

`crossOriginIsolation` is a frozen object:

```js
{ mode: 'opt-in',          // isolation is never on by default
  requested: false,        // the app's manifest flag, or the user's override
  active: false,           // window.crossOriginIsolated really is true
  coop: null, coep: null } // the headers the native host sent ('same-origin', 'credentialless' / 'require-corp')
```

Service workers, WebAssembly (`'wasm-unsafe-eval'`) and all workers work **without** isolation.
Only `SharedArrayBuffer` / `Atomics.wait` across workers and WASM threads (shared memory) need it.

## 20. Service worker

- The host bridge (`bridge/nativekit.ts`) no longer unregisters every service worker on native.
  It only retires the host's own generated PWA worker (`nativekit-sw.js` on the host origin).
- `IsolatedBrowserActivity` installs a `ServiceWorkerClient` on the WebView's
  `ServiceWorkerController` (the profile's controller when the app has its own profile). `sw.js`,
  `importScripts()` and every `fetch()` of the worker go through the same `routeRequest()` as the
  page: app files from the bundle (with the CSP, and COOP/COEP only for an app that opted in),
  external requests like the page's (section 22), everything else under the app's network mode.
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

## 21. Cross-origin isolation: opt-in per app (items 21, 26)

Like a normal site, a mini app is **not** cross-origin isolated unless it asks. By default the
host sends **no COOP and no COEP**, so popups keep `window.opener`, cross-origin iframes load, and
external images / scripts / fonts behave as in a browser. Every bundle response still carries the
CSP and `Cross-Origin-Resource-Policy: same-origin` (other origins cannot embed the app's files).

An app opts in in `nativekit.manifest.json`:

```json
{ "crossOriginIsolated": true }
```

The value must be a boolean (anything else is a manifest error). The user can override it per app:
`appBrowser.setCrossOriginIsolation(appId, 'manifest' | 'on' | 'off')` (stored in the app's policy as
`crossOriginIsolation`, default `'manifest'`; changing it stops the app's running session because
headers are fixed at launch). The broker passes the result to the native host
(`crossOriginIsolated` launch option) and to the page (`NativeKit.webRuntime.capabilities()`).

When the app opted in, every app document and worker script the host serves carries:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless     (WebView / Chromium 110 or newer)
Cross-Origin-Embedder-Policy: require-corp       (older WebView)
```

### Why COOP `same-origin` and not `same-origin-allow-popups`

Checked against the HTML spec, MDN and web.dev: a document is cross-origin isolated only with COOP
`same-origin` **plus** COEP `require-corp` or `credentialless`. `same-origin-allow-popups` with COEP
gives a COOP-protected page that is **not** isolated (`crossOriginIsolated === false`, no
`SharedArrayBuffer`), in the spec and in Chromium alike. Sending it would make the opt-in a no-op,
so the host never sends it together with COEP. The trade-off is the browser's own: an isolated
page loses `window.opener` to cross-origin popups. That is why isolation is opt-in, and why popup
login works by default (section 27).

### Why `credentialless` first, `require-corp` as the fallback

`credentialless` loads cross-origin `no-cors` subresources (images, fonts, media, scripts) without
a CORP header, by sending them without cookies; so most third-party resources keep working. It is
supported from Chromium 110, so the host reads the WebView version
(`WebViewCompat.getCurrentWebViewPackage`) and sends `credentialless` from major 110, else
`require-corp`. Under `require-corp` the host proxy (section 22) handles external GET subresources
and adds `Cross-Origin-Resource-Policy: cross-origin`, so they still load. CORS requests (`fetch`,
`crossorigin` attributes) need the server's CORS headers in both modes, as in a browser.

### What Android WebView really does with it

Android WebView today runs one renderer process per app, and Chromium closed the request for
cross-origin isolation in WebView as Won't Fix (issue 40914606): with these headers
`crossOriginIsolated` stays **false** and `SharedArrayBuffer` stays unavailable. The host still
sends exactly what a browser needs, and the page sees the truth: `capabilities()` reports
`requested: true, active: false`, and the probe rows `crossOriginIsolated`, `SharedArrayBuffer`,
`Atomics.wait` and `WASM thread` report `failed` instead of pretending. If a future WebView isolates,
the same headers turn it on with no change here. Nothing fakes `SharedArrayBuffer`.

## 22. Host proxy for external resources (items 22, 28)

### When the proxy is used

The most browser-like rule wins: **the WebView loads external resources itself** (its own cache,
CORS, cookies policy, the app's CSP), and the host proxy steps in only where the browser's own
loading cannot work under the app's rules:

- the app opted in to isolation **and** the WebView got COEP `require-corp` (older than 110): every
  external GET subresource goes through the proxy, which adds CORP so it is not blocked.

In `hosts` mode a host outside `allowedHosts` gets nothing, images / fonts / media included: a
passive URL could carry the app's data to any server. The route refuses it before the proxy, and
the proxy refuses such a hop (redirects too) before it sends the request.

Without isolation, or with COEP `credentialless`, nothing else is proxied. Frame documents and
request bodies are never proxied.

`ExternalResourceProxy` (Android), when it is used:

- fetches from the device **without cookies** (no cookie handler, no `Cookie`, `Origin`,
  `Referer` or `Sec-*` header forwarded; server `Set-Cookie` is dropped);
- answers with `Access-Control-Allow-Origin: <app origin>`, `Access-Control-Allow-Credentials`,
  `Cross-Origin-Resource-Policy: cross-origin`, `X-Content-Type-Options: nosniff`;
- follows redirects itself (max 5); every hop must be https, not on the user's blocked list, and
  pass the address check below.

### Private and local addresses (SSRF guard)

A page must not use the device as a door into the user's LAN or the device itself. On the first
request **and on every redirect hop** the proxy:

1. refuses local names before any lookup: `localhost`, `*.localhost`, `*.local`, `*.internal`,
   `*.home.arpa`;
2. resolves the host (`InetAddress.getAllByName`) and refuses it unless **every** address is
   public. Refused: `0.0.0.0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`,
   `192.0.0/24`, `192.0.2/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`,
   `224/4` and above (multicast, reserved, broadcast); `::`, `::1`, `fc00::/7`, `fe80::/10`,
   `fec0::/10`, `ff00::/8`, `2001:db8::/32`, `100::/64`; IPv4-mapped (`::ffff:a.b.c.d`),
   IPv4-compatible, NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) addresses are judged by the IPv4
   address inside them;
3. **DNS rebinding**: the connection goes out with `Proxy.NO_PROXY` through a TLS socket factory
   that checks the address the TCP socket **really connected to** before TLS starts, and closes it
   when that address is not public. A DNS answer that changes between the check and the connect
   cannot reach a private address. (Only https is ever fetched, so every connection passes there.)

Requests the WebView makes itself (not proxied) are the browser's own: they obey the app's CSP and
network mode, as in a browser, which also has no SSRF filter for page subresources.

What may load (page CSP and proxy agree, so allowed things produce no CSP errors):

| Mode | images, fonts, media | scripts | fetch / XHR |
| --- | --- | --- | --- |
| `sandboxed` | app bundle only | app bundle only | app bundle only |
| `hosts` | allowed hosts only | allowed hosts only | allowed hosts only |
| `full` | any `https:` origin | allowed hosts only | any `https:` |

The proxy also checks the response: a JavaScript MIME type from a host outside the allowed
hosts is refused (403), and in `hosts` mode a host outside the allowed hosts is refused before
any request goes out. To show images from a CDN, add the CDN host to `allowedHosts`.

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
fallback, so `WebAssembly.compile` / `instantiate` work **with or without isolation**. Posting a
shared `WebAssembly.Memory` to workers (WASM threads) needs a cross-origin isolated page: the app
must opt in (section 21) and the WebView must really isolate. Artifact mode is unchanged (no
`'wasm-unsafe-eval'`).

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

`examples/web-api-probe` (it opts in with `"crossOriginIsolated": true` so the isolation rows are
meaningful) has runtime rows that really run each feature: Cross-origin isolation (opt-in: shows
requested / active / the COOP and COEP sent), Worker (classic, module, blob), SharedWorker, MessageChannel worker-to-worker, BroadcastChannel, transferables,
OffscreenCanvas, crossOriginIsolated, SharedArrayBuffer, Atomics.wait in a worker, WASM compile,
WASM thread, SW register. Each row reports `works` or `failed: <reason>`.

## 27. Popup login

OAuth / social login popups (Google, Facebook, GitHub, ...) work like in a browser on Android:

- `window.open()` **with a user gesture** opens a popup WebView over the app with a Close bar
  (Back goes back in the popup, then closes it). Without a gesture nothing opens (the browser's
  popup blocker: `setJavaScriptCanOpenWindowsAutomatically(false)`).
- The popup is created through `onCreateWindow` / `WebViewTransport`, so it is a real opened
  window: `window.opener` and `postMessage` work, and `window.close()` from the popup closes it.
- It uses the app's own WebView profile (same cookies and storage as the app, never the host's or
  another app's). If the per-app profile cannot be set, no popup opens rather than one in the
  wrong profile.
- It loads like a browser tab: no proxy, no app CSP on the provider's pages, no NativeKit bridge
  (the bootstrap, the RPC channel and the JavaScript interfaces exist only in the app's WebView).
  Its top-level navigations are limited to the app's own origin (for the OAuth callback page,
  served from the bundle) and to https hosts the app's network mode allows: any https host in
  `full` mode, `allowedHosts` in `hosts` mode. A `sandboxed` app (no network) gets no popups.
- The popup keeps the app's restrictions: outside `full` mode the WebRTC constructors are
  removed (as on iOS), the user's blocked sites are refused for WebSockets, and in `hosts` mode
  every frame and subresource of the popup must come from `allowedHosts` too, so list the
  provider's asset / CDN hosts there as well (for example the provider's static-file domain).
- With isolation **off** (the default) the opener survives the provider's cross-origin pages.
  With isolation **on**, COOP `same-origin` makes the browser sever `window.opener` for
  cross-origin popups, exactly as in Chrome. Apps that need both can use the redirect flow, or let
  the OAuth callback page (same origin, same profile) hand the result back over
  `BroadcastChannel` / `localStorage` instead of `window.opener`.
- iOS: the same behaviour. WebKit asks `webView(_:createWebViewWith:for:windowFeatures:)` only
  for a user-gesture `window.open()` (`javaScriptCanOpenWindowsAutomatically = false`). The popup
  must be built from the configuration WebKit passes (WebKit checks that it is related to the
  opener), which keeps `window.opener`, the app's process pool and its own `WKWebsiteDataStore`.
  That configuration is a copy of the app's, so its `userContentController` still holds the
  bootstrap (with the session token) and the `NativeKitIsolatedTransport` handler. Before the
  popup is created it is replaced with a fresh `WKUserContentController` that holds only the
  restrictions (the WebRTC lockdown outside `full` mode and the user's blocked sites): no handler,
  no bootstrap, no token in the provider's page. As a second line of defence the host accepts a
  script message only when `message.webView` is the app's own web view. The popup
  (`MiniAppPopupViewController`) is shown full screen with a Close button; `window.close()` from
  the page closes it (`webViewDidClose`), so does a crash of its content process or closing the
  app. Its top-level navigations follow the Android rule (app origin, any https host in `full`,
  `allowedHosts` in `hosts`, never a blocked site); `sandboxed` apps get none, and the popup
  cannot open further popups. `window.open()` with no URL is allowed, its later navigation is
  checked.
- Alternative for providers that refuse sign-in inside an embedded web view: the host app can run the flow in
  `ASWebAuthenticationSession` (system browser sheet, callback URL scheme) and hand the result to
  the mini app. That is not wired to a mini-app API today; the redirect flow also works.

## 29. App updates and old service workers

A service worker can keep serving an old app version from Cache Storage after the bundle was
updated. The host prevents that: the bootstrap (document start, top frame, before any app script)
compares the bundle's integrity hash with the one this app origin last ran with
(`localStorage['__nativekit_bundle__']`). When it differs, it unregisters **every** service worker
registration of the app origin and deletes **all** of its Cache Storage, records the new hash, and
reloads once if anything was removed (`sessionStorage` guard, so never a reload loop). The reload is
a navigation no old worker controls, so the new bundle is what runs; the app's new `sw.js` then
registers fresh. localStorage, IndexedDB and cookies are the app's data and are kept. Each app has
its own origin and profile, so this never touches another app.

## 30. CI: Android compile check

`.github/workflows/android-compile.yml` runs on every push to `web-api` (and by hand): `npm ci`,
`npm run prepare:native`, `npm run ci:android` (native config + `cap sync android`), then
`./gradlew assembleDebug`. It compiles every Android plugin, including `IsolatedBrowserActivity`
and `ExternalResourceProxy`, so Java errors are caught on the branch. `verify.yml` and the signed
release build in `android.yml` are unchanged. iOS (`ios.yml`) still compiles only on `main` and
pull requests.
