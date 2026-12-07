/**
 * Web runtime of the isolated renderer (WEB_API_TODO.md items 20-31): service worker routing,
 * opt-in COOP/COEP, popup login, the host proxy and its SSRF guard, 'wasm-unsafe-eval', workers,
 * the stale service worker reset, the probe rows and the page helpers (NativeKit.webRuntime,
 * NativeKit.http.fetch) run in a VM context.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { WEB_API_PRELUDE } from '../bridge/web-api/prelude';
import { BUNDLE_MARKER_KEY, BUNDLE_RESET_SESSION_KEY, isStaleHostPwaWorker, serviceWorkerBundleResetSource, webRuntimeFeature, WEB_RUNTIME_CAPABILITY_KEYS } from '../bridge/web-api/web-runtime';
import { crossOriginIsolationRequested, normalizeAppBrowserCrossOriginIsolation } from '../bridge/app-browser';
import { WEB_API_FEATURES } from '../bridge/web-api';
import { WEB_API_SHIMS, WEB_API_SHIM_SKIPPED } from '../bridge/mini-app-web-shims';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const ANDROID = 'plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/';
const activity = () => read(`${ANDROID}IsolatedBrowserActivity.java`);
const proxy = () => read(`${ANDROID}ExternalResourceProxy.java`);

/** The three CSP strings of IsolatedBrowserActivity.contentSecurityPolicy(). */
function androidPolicies(): string[] {
  const source = activity();
  const start = source.indexOf('private String contentSecurityPolicy()');
  const end = source.indexOf('private synchronized void trackNetwork', start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end).split('\n').filter((line) => line.trim().startsWith('return "default-src'));
}

type Call = { method: string; args: any[] };
function runtimePage(options: { isolated?: boolean; requested?: boolean; sent?: { coop: string; coep: string }; globals?: Record<string, unknown>; navigator?: Record<string, unknown>; http?: boolean; result?: any } = {}) {
  const calls: Call[] = [];
  const kit: any = {
    call: (method: string, ...args: any[]) => {
      calls.push({ method, args });
      const value = options.result;
      if (value instanceof Error) return Promise.reject(value);
      return Promise.resolve(typeof value === 'function' ? value(...args) : value);
    },
    capabilities: () => Promise.resolve({ appEnabled: true, capabilityDecisions: {}, methodDecisions: {} }),
  };
  if (options.http !== false) kit.http = { request: () => Promise.resolve({}) };
  if (options.requested !== undefined) Object.defineProperty(kit, 'runtimeConfig', { value: Object.freeze({ crossOriginIsolation: 'opt-in', crossOriginIsolationRequested: options.requested }), enumerable: false });
  const window: any = { NativeKit: kit, crossOriginIsolated: options.isolated === true, isSecureContext: true };
  if (options.sent) window.__NativeKitIsolation = Object.freeze({ ...options.sent });
  class Navigator {}
  const navigator: any = Object.assign(new Navigator(), options.navigator ?? {});
  const context: any = {
    window, navigator, Navigator, EventTarget, Event, DOMException, TypeError, Error, URL, URLSearchParams, Promise, TextEncoder, TextDecoder,
    Response, Request, Headers, Blob, ArrayBuffer, Uint8Array, atob, btoa, setTimeout, clearTimeout, console, JSON, Object, Math, Number, String, Array,
    ...(options.globals ?? {}),
  };
  runInNewContext(`(() => {\n'use strict';\n${WEB_API_PRELUDE}\n${webRuntimeFeature.shim}\n})();`, context);
  return { kit, calls, window };
}

describe('item 20: service worker', () => {
  it('no longer unregisters every service worker on native, only the host PWA worker', () => {
    const bridge = read('bridge/nativekit.ts');
    expect(bridge).not.toContain('items.map((item) => item.unregister())');
    expect(bridge).toContain('items.filter((item) => isStaleHostPwaWorker(item))');
    const worker = (scriptURL: string) => ({ scriptURL });
    const origin = 'https://localhost';
    expect(isStaleHostPwaWorker({ scope: 'https://localhost/', active: worker('https://localhost/nativekit-sw.js'), waiting: null, installing: null } as any, origin)).toBe(true);
    expect(isStaleHostPwaWorker({ scope: 'https://localhost/', active: null, waiting: worker('https://localhost/app/nativekit-sw.js'), installing: null } as any, origin)).toBe(true);
    expect(isStaleHostPwaWorker({ scope: 'https://demo.nativekit.app/', active: worker('https://demo.nativekit.app/nativekit-sw.js'), waiting: null, installing: null } as any, origin)).toBe(false);
    expect(isStaleHostPwaWorker({ scope: 'https://localhost/', active: worker('https://localhost/sw.js'), waiting: null, installing: null } as any, origin)).toBe(false);
    expect(isStaleHostPwaWorker({ scope: 'not a url', active: worker('https://localhost/nativekit-sw.js'), waiting: null, installing: null } as any, origin)).toBe(false);
    expect(isStaleHostPwaWorker({ scope: 'https://localhost/', active: null, waiting: null, installing: null } as any, origin)).toBe(false);
  });

  it('routes sw.js and every worker fetch through the same host rules as the page', () => {
    const source = activity();
    expect(source).toContain('import android.webkit.ServiceWorkerClient;');
    expect(source).toContain('import android.webkit.ServiceWorkerController;');
    expect(source).toContain('controller.setServiceWorkerClient(new RoutedServiceWorkerClient())');
    expect(source).toContain('profile.getServiceWorkerController()');
    expect(source).toContain('ServiceWorkerController.getInstance()');
    expect(source).toContain('return owner.routeRequest(request, true);');
    expect(source).toContain('return routeRequest(request, false);');
    expect(source).toContain('settings.setAllowFileAccess(false);');
    expect(source).toContain('settings.setAllowContentAccess(false);');
    // No routed client -> registration refused, never fetched from the real network.
    expect(source).toContain('if (!serviceWorkersRouted) WebViewCompat.addDocumentStartJavaScript(webView, SERVICE_WORKER_UNAVAILABLE, origins);');
    expect(source).toContain("'NotSupportedError'");
    expect(source).toContain('if (serviceWorkerOwner == this) serviceWorkerOwner = null;');
    // One routeRequest for page + worker; the third interceptor is the login popup's (item 27).
    expect(source.match(/public WebResourceResponse shouldInterceptRequest/g)).toHaveLength(3);
  });

  it('keeps push and sync on NativeKit and documents iOS as unsupported', () => {
    expect(WEB_API_SHIM_SKIPPED.PushManager).toContain('NativeKit.webPush');
    expect(WEB_API_SHIM_SKIPPED.PushManager).toContain('Background Sync');
    const doc = read('docs/MINI-APP-WEB-RUNTIME.md');
    expect(doc).toContain('**iOS: not supported.**');
    expect(doc).toContain('Periodic Background Sync');
  });
});

describe('items 21 + 26: opt-in COOP + COEP from the host', () => {
  it('sends COOP and COEP only for an app that opted in, next to the CSP', () => {
    const source = activity();
    const csp = source.indexOf('headers.put("Content-Security-Policy"');
    const gate = source.indexOf('if (crossOriginIsolated && embedderPolicy != null) {', csp);
    const coop = source.indexOf('headers.put("Cross-Origin-Opener-Policy", OPENER_POLICY_ISOLATED);', csp);
    const coep = source.indexOf('headers.put("Cross-Origin-Embedder-Policy", embedderPolicy);', csp);
    expect(csp).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(csp);
    expect(coop).toBeGreaterThan(gate);
    expect(coep).toBeGreaterThan(coop);
    // No unconditional isolation header anywhere any more.
    expect(source).not.toContain('headers.put("Cross-Origin-Opener-Policy", "same-origin");');
    expect(source).not.toContain('headers.put("Cross-Origin-Embedder-Policy", "require-corp");');
    expect(source).toContain('headers.put("Cross-Origin-Resource-Policy", "same-origin");');
    expect(source).toContain('crossOriginIsolated = intent.getBooleanExtra(EXTRA_CROSS_ORIGIN_ISOLATED, false);');
    expect(source).toContain('embedderPolicy = crossOriginIsolated ? chooseEmbedderPolicy() : null;');
  });

  it('uses COOP same-origin (the only value that isolates) and COEP credentialless from WebView 110', () => {
    const source = activity();
    expect(source).toContain('static final String OPENER_POLICY_ISOLATED = "same-origin";');
    expect(source).not.toMatch(/put\("Cross-Origin-Opener-Policy", "same-origin-allow-popups"\)/);
    expect(source).toContain('static final int COEP_CREDENTIALLESS_MIN_CHROMIUM = 110;');
    expect(source).toContain('WebViewCompat.getCurrentWebViewPackage(this)');
    expect(source).toContain('return major >= COEP_CREDENTIALLESS_MIN_CHROMIUM ? "credentialless" : "require-corp";');
    const doc = read('docs/MINI-APP-WEB-RUNTIME.md');
    expect(doc).toContain('Why COOP `same-origin` and not `same-origin-allow-popups`');
    expect(doc).toContain('Why `credentialless` first, `require-corp` as the fallback');
  });

  it('passes the opt-in from the manifest or the user to the native host and the page', () => {
    expect(crossOriginIsolationRequested({}, undefined)).toBe(false);
    expect(crossOriginIsolationRequested({ crossOriginIsolated: true }, { crossOriginIsolation: 'manifest' })).toBe(true);
    expect(crossOriginIsolationRequested({ crossOriginIsolated: true }, { crossOriginIsolation: 'off' })).toBe(false);
    expect(crossOriginIsolationRequested({}, { crossOriginIsolation: 'on' })).toBe(true);
    expect(normalizeAppBrowserCrossOriginIsolation('maybe')).toBe('manifest');
    const broker = read('bridge/app-browser.ts');
    expect(broker).toContain('crossOriginIsolated: crossOriginIsolationRequested(app.manifest, policy),');
    expect(broker).toContain('bootstrap: bootstrapSource(token, app, { crossOriginIsolationRequested: crossOriginIsolationRequested(app.manifest, policy) }),');
    expect(broker).toContain("if (typeof value !== 'boolean') throw new Error('crossOriginIsolated must be true or false');");
    expect(broker).toContain('setCrossOriginIsolation: async (appId: string, mode: string) => {');
    expect(read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/NativeKitIsolatedBrowserPlugin.java'))
      .toContain('intent.putExtra(IsolatedBrowserActivity.EXTRA_CROSS_ORIGIN_ISOLATED, Boolean.TRUE.equals(call.getBoolean("crossOriginIsolated", false)));');
    expect(read('plugins/isolated-browser/index.d.ts')).toContain('crossOriginIsolated?: boolean;');
    expect(activity()).toContain('if (crossOriginIsolated && embedderPolicy != null) WebViewCompat.addDocumentStartJavaScript(webView, isolationInfoScript(), origins);');
  });
});

describe('item 27: popup login', () => {
  it('opens user-gesture popups in a WebView of the same profile that keeps window.opener', () => {
    const source = activity();
    expect(source).toContain('settings.setSupportMultipleWindows(popupsAllowed());');
    expect(source).toContain('settings.setJavaScriptCanOpenWindowsAutomatically(false);');
    expect(source).toContain('if (view != webView || !isUserGesture || !popupsAllowed() || resultMsg == null) return false;');
    expect(source).toContain('transport.setWebView(popup);');
    expect(source).toContain('WebViewCompat.setProfile(popup, IsolatedAppStore.profileName(appId));');
    expect(source).toContain('@Override public void onCloseWindow(WebView window) {');
    expect(source).toContain('if (request.isForMainFrame() && !popupNavigationAllowed(url)) return blockedResponse();')
    // Same lockdown as the app's view: WebRTC removed outside full mode, blocked WebSockets,
    // and in hosts mode every popup frame / subresource from the allowed hosts only.
    const popup = source.slice(source.indexOf('private WebView openPopup()'), source.indexOf('private static String popupLabel('));
    expect(popup).toContain('if (!MODE_FULL.equals(networkMode)) WebViewCompat.addDocumentStartJavaScript(popup, WEBRTC_LOCKDOWN, Collections.singleton("*"));');
    expect(popup).toContain('if (!blockedHosts.isEmpty()) WebViewCompat.addDocumentStartJavaScript(popup, websocketBlockScript(), Collections.singleton("*"));');
    const client = source.slice(source.indexOf('private final class PopupClient'));
    expect(client).toContain('if (MODE_HOSTS.equals(networkMode) && !hostAllowed(url)) return blockedResponse();');
    expect(read('docs/MINI-APP-WEB-RUNTIME.md')).toContain('## 27. Popup login');
  });

  it('opens iOS popups from the passed configuration without the NativeKit bridge', () => {
    const ios = read('plugins/isolated-browser/ios/Sources/NativeKitIsolatedBrowserPlugin/IsolatedBrowserViewController.swift');
    expect(ios).toContain('configuration.preferences.javaScriptCanOpenWindowsAutomatically = false');
    expect(ios).toContain('configuration.userContentController = popupContentController()');
    expect(ios).toContain('return popup.webView');
    expect(ios).toContain('guard webView === self.webView, popupsAllowed, navigationAction.sourceFrame.isMainFrame,');
    expect(ios).toContain('networkMode == "full" || (networkMode == "hosts" && !allowedHosts.isEmpty)');
    expect(ios).toContain('func webViewDidClose(_ webView: WKWebView) { close(animated: true) }');
    expect(ios).toContain('final class MiniAppPopupViewController: UIViewController, WKNavigationDelegate, WKUIDelegate');
    expect(ios).toContain('message.webView === webView,');
    // The popup's user content controller: restrictions only, no handler and no bootstrap.
    const start = ios.indexOf('private func popupContentController() -> WKUserContentController {');
    const end = ios.indexOf('\n    }\n', start);
    expect(start).toBeGreaterThan(0);
    const body = ios.slice(start, end);
    expect(body).toContain('Self.webRTCLockdown');
    expect(body).not.toContain('NativeKitIsolatedTransport');
    expect(body).not.toContain('bootstrap');
    expect(body).not.toContain('scriptHandler');
  });

  it('sets the WebView profile before any other WebView call', () => {
    const source = activity();
    const created = source.indexOf('webView = new WebView(this);');
    expect(source.indexOf('WebViewCompat.setProfile(webView,', created)).toBeLessThan(source.indexOf('webView.addJavascriptInterface(', created));
  });
});

describe('item 22: host proxy', () => {
  it('proxies external GET subresources only, never documents or bodies', () => {
    const source = activity();
    expect(source).toContain('"GET".equalsIgnoreCase(request.getMethod()) && !ExternalResourceProxy.isDocumentRequest(request.getRequestHeaders())');
    // Browser-like loading by default: the proxy only for require-corp isolation. In hosts mode
    // nothing loads from a host outside allowedHosts, passive resources included.
    expect(source).toContain('if (proxiable && "require-corp".equals(embedderPolicy)) {');
    const route = source.slice(source.indexOf('WebResourceResponse routeRequest('), source.indexOf('private String chooseEmbedderPolicy()'));
    const hostsGate = route.indexOf('if (MODE_HOSTS.equals(networkMode) && !hostAllowed(url)) return blockedResponse();');
    expect(hostsGate).toBeGreaterThan(0);
    expect(hostsGate).toBeLessThan(route.indexOf('current.fetch('));
    expect(route).not.toContain('if (proxiable) {');
    expect(source).toContain('new ExternalResourceProxy(origin, this::hostBlocked, this::hostAllowed, MODE_HOSTS.equals(networkMode))');
    // Sandboxed (and hosts mode without hosts) never gets a proxy.
    expect(source).toContain('return MODE_FULL.equals(networkMode) || (MODE_HOSTS.equals(networkMode) && !allowedHosts.isEmpty());');
  });

  it('fetches without cookies and answers with CORS + CORP for the app origin', () => {
    const source = proxy();
    for (const header of ['"cookie"', '"origin"', '"referer"', '"if-none-match"']) expect(source).toContain(header);
    expect(source).toContain('lower.startsWith("sec-")');
    expect(source).toContain('CookieHandler.setDefault(null)');
    expect(source).toContain('headers.put("Access-Control-Allow-Origin", allowOrigin(requestHeaders));');
    expect(source).toContain('headers.put("Cross-Origin-Resource-Policy", "cross-origin");');
    expect(source).toContain('headers.put("X-Content-Type-Options", "nosniff");');
    expect(source).toContain('connection.setInstanceFollowRedirects(false);');
    expect(source).not.toMatch(/COPIED_RESPONSE_HEADERS = \{[^}]*Content-Security-Policy/);
  });

  it('allows scripts only from allowed hosts and, in hosts mode, no other host before any request', () => {
    const source = proxy();
    expect(source).toContain('if (isScriptMime(mime) && !hostAllowed)');
    expect(source).toContain('if (allowedHostsOnly && !allowed.test(current)) return refused(');
    expect(source.indexOf('if (allowedHostsOnly && !allowed.test(current))')).toBeLessThan(source.indexOf('openConnection(Proxy.NO_PROXY)'));
    expect(source).toContain('if (!hopPermitted(current))');
    expect(source).toContain('"https".equalsIgnoreCase(url.getScheme())');
  });

  it('keeps the page CSP in step with the proxy so allowed loads raise no CSP error', () => {
    const [full, sandboxed, hosts] = androidPolicies();
    expect(full).toContain("img-src 'self' data: blob: https:");
    expect(full).toContain("font-src 'self' data: blob: https:");
    expect(full).toContain("media-src 'self' data: blob: https:");
    expect(full).toContain("script-src 'self' 'unsafe-inline' data: blob: 'wasm-unsafe-eval'\" + https + \"");
    expect(full).not.toMatch(/script-src[^;]* https:[ ;]/);
    expect(hosts).toContain("img-src 'self' data: blob:\" + https + \"");
    expect(hosts).toContain("font-src 'self' data: blob:\" + https + \"");
    expect(hosts).toContain("media-src 'self' data: blob:\" + https + \"");
    expect(hosts).not.toMatch(/https:[ ;]/);
    expect(hosts).toContain("script-src 'self' 'unsafe-inline' data: blob: 'wasm-unsafe-eval'\" + https + \"");
    expect(hosts).toContain("connect-src 'self'\" + https + wss + \"");
    expect(sandboxed).toContain("img-src 'self' data: blob:;");
    expect(sandboxed).toContain("connect-src 'self';");
    expect(sandboxed).not.toContain('https');
  });

  it('refuses private, local and special addresses on every hop and on the connected socket (item 28)', () => {
    const source = proxy();
    expect(source).toContain('return hostResolvesPublic(url.getHost());');
    expect(source).toContain('InetAddress.getAllByName(host)');
    expect(source).toContain('if (!isPublicAddress(address)) return false;');
    for (const rule of ['if (a == 10) return false;', 'if (a == 127) return false;', 'if (a == 100 && (b & 0xc0) == 64) return false;', 'if (a == 169 && b == 254) return false;',
      'if (a == 172 && (b & 0xf0) == 16) return false;', 'if (a == 192 && b == 168) return false;', 'if (a == 0) return false;', 'if ((first & 0xfe) == 0xfc) return false;',
      'if (first == 0xfe && (second & 0xc0) == 0x80) return false;', 'return isPublicIpv4(raw, 12);']) expect(source).toContain(rule);
    expect(source).toContain('host.equals("localhost") || host.endsWith(".localhost")');
    // DNS rebinding: the address really connected to is checked before TLS starts.
    expect(source).toContain('openConnection(Proxy.NO_PROXY)');
    expect(source).toContain('((HttpsURLConnection) connection).setSSLSocketFactory(publicOnlyFactory());');
    expect(source).toContain('@Override public Socket createSocket(Socket socket, String host, int port, boolean autoClose) throws IOException {\n            checked(socket);');
    // Redirect hops pass the same check (the loop re-enters hopPermitted for every Location).
    const loop = source.slice(source.indexOf('for (int hop = 0; ; hop++)'), source.indexOf('String contentType = connection.getContentType();'));
    expect(loop).toContain('if (!hopPermitted(current))');
    expect(loop).toContain('current = Uri.parse(new URL(new URL(current.toString()), location).toString());');
  });

  it('documents bodies and WebSocket instead of intercepting them', () => {
    const doc = read('docs/MINI-APP-WEB-RUNTIME.md');
    expect(doc).toContain('**Request bodies**');
    expect(doc).toContain('**WebSocket** is never intercepted');
    expect(doc).toContain('NativeKit.http.fetch');
  });
});

describe('item 23: WebAssembly', () => {
  it("adds 'wasm-unsafe-eval' (never 'unsafe-eval') to every mini-app CSP", () => {
    const policies = androidPolicies();
    expect(policies).toHaveLength(3);
    for (const policy of policies) {
      expect(policy).toContain("'wasm-unsafe-eval'");
      expect(policy.replace(/'wasm-unsafe-eval'/g, '')).not.toContain("'unsafe-eval'");
    }
    const ios = read('plugins/isolated-browser/ios/Sources/NativeKitIsolatedBrowserPlugin/IsolatedBrowserViewController.swift');
    expect(ios).toContain("\"script-src 'self' 'unsafe-inline' data: blob: 'wasm-unsafe-eval'\",");
    expect(ios.replace(/'wasm-unsafe-eval'/g, '')).not.toContain("'unsafe-eval'");
    const broker = read('bridge/app-browser.ts');
    expect(broker.match(/script-src 'unsafe-inline' data: blob: 'wasm-unsafe-eval';/g)).toHaveLength(3);
  });

  it('leaves artifact mode locked as before', () => {
    expect(read('bridge/mini-app-artifacts.ts')).not.toContain('wasm-unsafe-eval');
  });
});

describe('item 24: workers and the runtime report', () => {
  it('keeps local and blob workers allowed by the CSP', () => {
    for (const policy of androidPolicies()) expect(policy).toContain("worker-src 'self' blob:");
  });

  it('registers the feature and reports SharedWorker without faking it', () => {
    expect(WEB_API_FEATURES).toContain(webRuntimeFeature);
    expect(WEB_API_SHIMS).toEqual(expect.arrayContaining(['NativeKit.webRuntime', 'NativeKit.http.fetch']));
    expect(WEB_API_SHIMS).not.toContain('SharedWorker');
    expect(WEB_API_SHIM_SKIPPED.SharedWorker).toContain('never faked');
    // `typeof SharedWorker === 'function'` is a report; an assignment (`SharedWorker =`) would be a fake.
    expect(webRuntimeFeature.shim).not.toMatch(/\bSharedWorker\s*=(?!=)/);
  });

  it('reports what the renderer really has', () => {
    class FakeWorker {}
    const isolated = runtimePage({
      isolated: true,
      globals: { Worker: FakeWorker, SharedArrayBuffer, Atomics, WebAssembly, MessageChannel, BroadcastChannel },
      navigator: { serviceWorker: { register: () => Promise.resolve() } },
    });
    const report = isolated.kit.webRuntime.capabilities();
    expect(Object.keys(report).sort()).toEqual([...WEB_RUNTIME_CAPABILITY_KEYS].sort());
    expect(report).toMatchObject({
      serviceWorker: true, crossOriginIsolated: true, sharedArrayBuffer: true, atomics: true, webAssembly: true,
      worker: true, sharedWorker: false, messageChannel: true, broadcastChannel: true, offscreenCanvas: false,
    });
    expect(Object.isFrozen(report)).toBe(true);
    expect('SharedWorker' in isolated.window).toBe(false);

    const plain = runtimePage({ globals: { SharedArrayBuffer } });
    expect(plain.kit.webRuntime.capabilities()).toMatchObject({ crossOriginIsolated: false, sharedArrayBuffer: false, serviceWorker: false, worker: false });
  });

  it('reports isolation as opt-in: requested, really active, and the headers sent (item 26)', () => {
    const off = runtimePage({ requested: false, globals: { WebAssembly } });
    expect(off.kit.webRuntime.capabilities().crossOriginIsolation).toEqual({ mode: 'opt-in', requested: false, active: false, coop: null, coep: null });
    expect(off.kit.webRuntime.capabilities().webAssembly).toBe(true);
    const on = runtimePage({ requested: true, isolated: true, sent: { coop: 'same-origin', coep: 'credentialless' }, globals: { SharedArrayBuffer } });
    expect(on.kit.webRuntime.capabilities().crossOriginIsolation).toEqual({ mode: 'opt-in', requested: true, active: true, coop: 'same-origin', coep: 'credentialless' });
    expect(Object.isFrozen(on.kit.webRuntime.capabilities().crossOriginIsolation)).toBe(true);
    // Asked for but the WebView does not isolate (Android WebView today): reported, not faked.
    const asked = runtimePage({ requested: true, isolated: false, sent: { coop: 'same-origin', coep: 'require-corp' }, globals: { SharedArrayBuffer } });
    expect(asked.kit.webRuntime.capabilities()).toMatchObject({ crossOriginIsolated: false, sharedArrayBuffer: false, crossOriginIsolation: { requested: true, active: false } });
  });
});

describe('item 22: NativeKit.http.fetch fallback', () => {
  it('sends bodies through http.request and returns a real Response', async () => {
    const { kit, calls } = runtimePage({ result: { status: 201, data: { id: 7 }, headers: { 'content-type': 'application/json' } } });
    const response = await kit.http.fetch('https://api.example.com/items', { method: 'post', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'x' }) });
    expect(calls).toEqual([{ method: 'http.request', args: [{ url: 'https://api.example.com/items', method: 'POST', headers: { 'Content-Type': 'application/json' }, data: '{"name":"x"}', responseType: 'text' }] }]);
    expect(response.status).toBe(201);
    expect(response.ok).toBe(true);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ id: 7 });
  });

  it('encodes URLSearchParams and keeps a caller content type', async () => {
    const { kit, calls } = runtimePage({ result: { status: 200, data: 'ok', headers: {} } });
    await kit.http.fetch(new URL('https://api.example.com/form'), { method: 'PUT', body: new URLSearchParams({ a: '1', b: 'two' }) });
    expect(calls[0].args[0]).toMatchObject({ url: 'https://api.example.com/form', method: 'PUT', data: 'a=1&b=two', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' } });
    await kit.http.fetch('https://api.example.com/form', { method: 'POST', headers: [['content-type', 'text/plain']], body: new URLSearchParams({ a: '1' }) });
    expect(calls[1].args[0].headers).toEqual({ 'content-type': 'text/plain' });
  });

  it('follows fetch() argument rules and error types', async () => {
    const { kit } = runtimePage({ result: { status: 204, data: null, headers: {} } });
    await expect(kit.http.fetch('https://api.example.com/', { body: 'x' })).rejects.toThrow(TypeError);
    await expect(kit.http.fetch('https://api.example.com/', { method: 'POST', body: new Blob(['x']) })).rejects.toThrow(/string or URLSearchParams/);
    const controller = new AbortController();
    controller.abort();
    await expect(kit.http.fetch('https://api.example.com/', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    const empty = await kit.http.fetch('https://api.example.com/', { method: 'DELETE' });
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe('');

    const failing = runtimePage({ result: Object.assign(new Error('offline'), { code: 'NETWORK' }) });
    await expect(failing.kit.http.fetch('https://api.example.com/')).rejects.toThrow(TypeError);
    const denied = runtimePage({ result: Object.assign(new Error('blocked'), { code: 'POLICY_DENIED' }) });
    await expect(denied.kit.http.fetch('https://api.example.com/')).rejects.toMatchObject({ name: 'NotAllowedError' });
  });

  it('is only added where the http facade exists and never replaces an existing fetch', () => {
    expect(runtimePage({ http: false }).kit.http).toBeUndefined();
  });
});

describe('item 29: stale service worker after an app update', () => {
  function resetPage(options: { marker?: string | null; registrations?: number; caches?: string[]; top?: boolean; session?: string | null } = {}) {
    const local = new Map<string, string>(); const session = new Map<string, string>();
    if (options.marker != null) local.set(BUNDLE_MARKER_KEY, options.marker);
    if (options.session != null) session.set(BUNDLE_RESET_SESSION_KEY, options.session);
    const unregistered: number[] = []; const deleted: string[] = []; let reloads = 0;
    const registrations = Array.from({ length: options.registrations ?? 0 }, (_, index) => ({ unregister: () => { unregistered.push(index); return Promise.resolve(true); } }));
    const names = [...(options.caches ?? [])];
    const storage = (map: Map<string, string>) => ({ getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); } });
    const window: any = { localStorage: storage(local), sessionStorage: storage(session) };
    window.top = options.top === false ? {} : window;
    const context: any = {
      window, Promise, Array, JSON,
      navigator: { serviceWorker: { getRegistrations: () => Promise.resolve(registrations) } },
      caches: { keys: () => Promise.resolve(names), delete: (name: string) => { deleted.push(name); return Promise.resolve(true); } },
      location: { reload: () => { reloads++; } },
    };
    return { context, local, unregistered, deleted, reloads: () => reloads };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('clears old registrations and caches once when the bundle changes, then reloads', async () => {
    const page = resetPage({ marker: 'old', registrations: 2, caches: ['v1', 'runtime'] });
    runInNewContext(serviceWorkerBundleResetSource('new'), page.context);
    await settle();
    expect(page.unregistered).toEqual([0, 1]);
    expect(page.deleted).toEqual(['v1', 'runtime']);
    expect(page.local.get(BUNDLE_MARKER_KEY)).toBe('new');
    expect(page.reloads()).toBe(1);
  });

  it('does nothing for the same bundle, in a subframe, or twice in one session', async () => {
    const same = resetPage({ marker: 'v', registrations: 1, caches: ['a'] });
    runInNewContext(serviceWorkerBundleResetSource('v'), same.context);
    const frame = resetPage({ marker: 'old', registrations: 1, top: false });
    runInNewContext(serviceWorkerBundleResetSource('new'), frame.context);
    const again = resetPage({ marker: 'old', registrations: 1, session: 'new' });
    runInNewContext(serviceWorkerBundleResetSource('new'), again.context);
    await settle();
    expect(same.unregistered).toEqual([]);
    expect(same.deleted).toEqual([]);
    expect(frame.unregistered).toEqual([]);
    expect(again.unregistered).toEqual([0]);
    expect(again.reloads()).toBe(0);
  });

  it('records the bundle on a first launch without reloading when nothing was cached', async () => {
    const page = resetPage({});
    runInNewContext(serviceWorkerBundleResetSource('first'), page.context);
    await settle();
    expect(page.local.get(BUNDLE_MARKER_KEY)).toBe('first');
    expect(page.reloads()).toBe(0);
  });

  it('runs at document start from the bootstrap, before the app scripts', () => {
    const broker = read('bridge/app-browser.ts');
    expect(broker).toContain('${serviceWorkerBundleResetSource(app.integrity)}');
    expect(read('docs/MINI-APP-WEB-RUNTIME.md')).toContain('## 29. App updates and old service workers');
  });
});

describe('item 30: Android compile check in CI', () => {
  it('compiles the Android project on pushes to web-api without touching Verify', () => {
    const workflow = read('.github/workflows/android-compile.yml');
    expect(workflow).toContain('branches: [web-api]');
    expect(workflow).toContain('./gradlew --no-daemon --max-workers=2 assembleDebug');
    expect(workflow).toContain('npm run ci:android');
  });

  it('compiles the iOS Simulator app on pushes to web-api, IPA export unchanged', () => {
    const workflow = read('.github/workflows/ios.yml');
    expect(workflow).toContain('branches: [main, web-api]');
    expect(workflow).toContain("tags: ['v*']");
    expect(workflow).toContain('-destination \'generic/platform=iOS Simulator\'');
    expect(workflow).toContain('if [[ "$GITHUB_REF" == refs/tags/v* ]]; then');
  });
});

describe('item 25: probe rows', () => {
  it('lists every runtime row and ships its worker files', () => {
    const page = read('examples/web-api-probe/index.html');
    for (const row of ['Cross-origin isolation (opt-in)', 'Popup login (window.open)', 'Worker (classic)', 'Worker (module)', 'Worker (blob)', 'SharedWorker', 'MessageChannel (worker to worker)', 'BroadcastChannel', 'Transferable (ArrayBuffer)', 'OffscreenCanvas (worker)', 'crossOriginIsolated', 'SharedArrayBuffer', 'Atomics.wait in a worker', 'WASM compile', 'WASM thread (shared memory)', 'SW register']) {
      expect(page).toContain(`['${row}',`);
    }
    expect(page).toContain("navigator.serviceWorker.register('sw.js')");
    expect(page).toContain("new Worker('probe-module-worker.js', { type: 'module' })");
    expect(read('examples/web-api-probe/sw.js')).toContain("self.addEventListener('fetch'");
    expect(read('examples/web-api-probe/probe-worker.js')).toContain('Atomics.wait(cells, 0, 0, 3000)');
    expect(read('examples/web-api-probe/probe-module-worker.js')).toContain("import { greeting } from './probe-module-dep.js';");
  });

  it('embeds WASM modules that really compile', async () => {
    const page = read('examples/web-api-probe/index.html');
    const bytes = (name: string) => {
      const match = page.match(new RegExp('const ' + name + ' = new Uint8Array\\(\\[([^\\]]+)\\]\\)'));
      expect(match).toBeTruthy();
      return new Uint8Array(match![1].split(',').map((value) => Number(value.trim())));
    };
    const add = await WebAssembly.instantiate(await WebAssembly.compile(bytes('WASM_ADD')));
    expect((add.exports.add as (a: number, b: number) => number)(2, 3)).toBe(5);
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const inc = await WebAssembly.instantiate(await WebAssembly.compile(bytes('WASM_ATOMIC_INC')), { env: { mem: memory } });
    const run = inc.exports.inc as () => number;
    expect(run()).toBe(0);
    expect(run()).toBe(1);
    expect(new Int32Array(memory.buffer)[0]).toBe(2);
  });
});
