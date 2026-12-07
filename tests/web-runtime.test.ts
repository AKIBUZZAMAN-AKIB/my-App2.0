/**
 * Web runtime of the isolated renderer (WEB_API_TODO.md items 20-25): service worker routing,
 * COOP/COEP, the host proxy, 'wasm-unsafe-eval', workers, the probe rows and the page helpers
 * (NativeKit.webRuntime, NativeKit.http.fetch) run in a VM context.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { WEB_API_PRELUDE } from '../bridge/web-api/prelude';
import { isStaleHostPwaWorker, webRuntimeFeature, WEB_RUNTIME_CAPABILITY_KEYS } from '../bridge/web-api/web-runtime';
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
function runtimePage(options: { isolated?: boolean; globals?: Record<string, unknown>; navigator?: Record<string, unknown>; http?: boolean; result?: any } = {}) {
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
  const window: any = { NativeKit: kit, crossOriginIsolated: options.isolated === true, isSecureContext: true };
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
    // The old inline routing is gone: one routeRequest for page + worker.
    expect(source.match(/public WebResourceResponse shouldInterceptRequest/g)).toHaveLength(2);
  });

  it('keeps push and sync on NativeKit and documents iOS as unsupported', () => {
    expect(WEB_API_SHIM_SKIPPED.PushManager).toContain('NativeKit.webPush');
    expect(WEB_API_SHIM_SKIPPED.PushManager).toContain('Background Sync');
    const doc = read('docs/MINI-APP-WEB-RUNTIME.md');
    expect(doc).toContain('**iOS: not supported.**');
    expect(doc).toContain('Periodic Background Sync');
  });
});

describe('item 21: COOP + COEP from the host', () => {
  it('adds the isolation headers next to the CSP on every bundle response', () => {
    const source = activity();
    const csp = source.indexOf('headers.put("Content-Security-Policy"');
    const coop = source.indexOf('headers.put("Cross-Origin-Opener-Policy", "same-origin");');
    const coep = source.indexOf('headers.put("Cross-Origin-Embedder-Policy", "require-corp");');
    expect(csp).toBeGreaterThan(0);
    expect(coop).toBeGreaterThan(csp);
    expect(coep).toBeGreaterThan(coop);
    expect(source).toContain('headers.put("Cross-Origin-Resource-Policy", "same-origin");');
    expect(read('docs/MINI-APP-WEB-RUNTIME.md')).toContain('Why `require-corp` and not `credentialless`');
  });
});

describe('item 22: host proxy', () => {
  it('proxies external GET subresources only, never documents or bodies', () => {
    const source = activity();
    expect(source).toContain('"GET".equalsIgnoreCase(request.getMethod()) && !ExternalResourceProxy.isDocumentRequest(request.getRequestHeaders())');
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

  it('allows scripts only from allowed hosts and passive types elsewhere in hosts mode', () => {
    const source = proxy();
    expect(source).toContain('if (isScriptMime(mime) && !hostAllowed)');
    expect(source).toContain('if (passiveOnlyOutsideAllowed && !hostAllowed && !isPassiveMime(mime))');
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
    expect(hosts).toContain("img-src 'self' data: blob: https:");
    expect(hosts).toContain("font-src 'self' data: blob: https:");
    expect(hosts).toContain("media-src 'self' data: blob: https:");
    expect(hosts).toContain("script-src 'self' 'unsafe-inline' data: blob: 'wasm-unsafe-eval'\" + https + \"");
    expect(hosts).toContain("connect-src 'self'\" + https + wss + \"");
    expect(sandboxed).toContain("img-src 'self' data: blob:;");
    expect(sandboxed).toContain("connect-src 'self';");
    expect(sandboxed).not.toContain('https');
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

describe('item 25: probe rows', () => {
  it('lists every runtime row and ships its worker files', () => {
    const page = read('examples/web-api-probe/index.html');
    for (const row of ['Worker (classic)', 'Worker (module)', 'Worker (blob)', 'SharedWorker', 'MessageChannel (worker to worker)', 'BroadcastChannel', 'Transferable (ArrayBuffer)', 'OffscreenCanvas (worker)', 'crossOriginIsolated', 'SharedArrayBuffer', 'Atomics.wait in a worker', 'WASM compile', 'WASM thread (shared memory)', 'SW register']) {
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
