import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { webApiShimSource, WEB_API_SHIMS, WEB_API_SHIM_SKIPPED } from '../bridge/mini-app-web-shims';
import {
  MINI_APP_POLICY_CAPABILITIES, MINI_APP_PROMPT_BY_DEFAULT_CAPABILITIES,
  MINI_APP_WEB_API_CAPABILITIES, MINI_APP_WEB_PERMISSIONS,
  MINI_APP_METHOD_CAPABILITIES, capabilityForMiniAppPolicyKey,
} from '../bridge/mini-app-native-policy';
import { CAPABILITY_LABELS } from '../bridge/mini-app-panel';

const read = (p: string) => readFileSync(resolve(__dirname, '..', p), 'utf8');
const JAVA = 'plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/';
const broker = read(`${JAVA}IsolatedBrowserBrokerService.java`);
const activity = read(`${JAVA}IsolatedBrowserActivity.java`);
const plugin = read(`${JAVA}NativeKitIsolatedBrowserPlugin.java`);
const store = read(`${JAVA}MiniAppPolicyStore.java`);
const runtime = read(`${JAVA}MiniAppRuntimePermissionActivity.java`);
const manifest = read('plugins/isolated-browser/android/src/main/AndroidManifest.xml');
const appManifest = read('android/app/src/main/AndroidManifest.xml');

describe('web-platform permissions: policy tables', () => {
  const kinds = ['microphone', 'cameraCapture', 'geolocation', 'fileChooser'];

  it('adds one capability and one web.<kind> policy key per kind', () => {
    for (const kind of kinds) {
      expect(MINI_APP_POLICY_CAPABILITIES).toContain(kind);
      expect(MINI_APP_WEB_PERMISSIONS[`web.${kind}`]).toBe(kind);
      expect(capabilityForMiniAppPolicyKey(`web.${kind}`)).toBe(kind);
      expect(CAPABILITY_LABELS[kind]?.label).toBeTruthy();
    }
    // Web permissions plus every web-platform API capability (WEB_API_TODO.md) start at ask.
    expect([...MINI_APP_PROMPT_BY_DEFAULT_CAPABILITIES].sort()).toEqual([...kinds, ...MINI_APP_WEB_API_CAPABILITIES].sort());
  });

  it('never exposes web permissions as broker methods a slot could call', () => {
    for (const key of Object.keys(MINI_APP_WEB_PERMISSIONS)) expect(MINI_APP_METHOD_CAPABILITIES[key]).toBeUndefined();
  });

  it('starts web permissions at ask (never allow) even when not requested', () => {
    expect(store).toMatch(/requestedSet\.contains\(capability\) \|\| isPromptByDefault\(capability\) \? ASK : BLOCK/);
    expect(store).toContain('MiniAppMethodCapabilities.WEB_PERMISSIONS.get(method)');
  });

  it('broker kinds match the policy table', () => {
    for (const kind of kinds) expect(broker).toContain(`"${kind}"`);
  });
});

describe('web-platform permissions: host-only grant path', () => {
  it('treats a decision message from a slot as a policy violation', () => {
    expect(broker).toMatch(/case MSG_PANEL_RESPONSE:\s*case MSG_WEB_PERMISSION_DECISION:\s*\/\/ Only the host grants/);
    expect(broker).toContain('|| what == MSG_WEB_PERMISSION_DECISION;');
  });

  it('validates ask ids and kinds from the slot', () => {
    expect(broker).toContain('static boolean isValidAskId(String askId)');
    expect(broker).toContain('static java.util.List<String> validWebPermissionKinds(');
    expect(broker).toContain('MAX_PENDING_WEB_ASKS');
  });

  it('the slot hooks WebChromeClient and only asks the host', () => {
    expect(activity).not.toContain('setWebChromeClient(new WebChromeClient())');
    expect(activity).toContain('setWebChromeClient(new GatedChromeClient())');
    for (const hook of ['onPermissionRequest(', 'onPermissionRequestCanceled(', 'onGeolocationPermissionsShowPrompt(',
      'onGeolocationPermissionsHidePrompt(', 'onShowFileChooser(', 'onShowCustomView(', 'onHideCustomView(']) {
      expect(activity).toContain(hook);
    }
    expect(activity).toContain('MSG_WEB_PERMISSION_ASK');
    expect(activity).not.toMatch(/requestPermissions\(/);
    expect(activity).not.toContain('MiniAppPolicyStore.');
    // Geolocation grants are never retained by WebView itself.
    expect(activity).toMatch(/callback\.invoke\(requestOrigin, granted\.contains\("geolocation"\), false\)/);
  });

  it('the host decides each kind natively and requests runtime permissions in the host process', () => {
    expect(plugin).toContain('public void onWebPermissionAsk(');
    expect(plugin).toMatch(/decideNatively\(sessionId, appId, title, kind, "web\." \+ kind/);
    expect(plugin).toContain('MiniAppRuntimePermissionActivity.request(');
    expect(runtime).toContain('requestPermissions(entry.permissions');
    const entry = manifest.match(/<activity\s+android:name="dev\.nativekit\.isolatedbrowser\.MiniAppRuntimePermissionActivity"[\s\S]*?\/>/)?.[0];
    expect(entry).toBeTruthy();
    expect(entry).toContain('android:exported="false"');
    expect(entry).not.toContain('android:process');
  });

  it('the app declares the runtime permissions the host asks for', () => {
    for (const permission of ['RECORD_AUDIO', 'CAMERA', 'ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION']) {
      expect(appManifest).toContain(`android.permission.${permission}`);
    }
  });
});

type Call = { method: string; args: unknown[] };

function sandbox(options: { share?: boolean; vibrate?: boolean; notification?: boolean; display?: string; active?: boolean } = {}) {
  const calls: Call[] = [];
  const result = (method: string, value: unknown) => (...args: unknown[]) => { calls.push({ method, args }); return Promise.resolve(value); };
  class Navigator {}
  const navigator = new Navigator() as Record<string, unknown>;
  if (options.share) (Navigator.prototype as any).share = function share() { return Promise.resolve('native'); };
  if (options.vibrate) (Navigator.prototype as any).vibrate = function vibrate() { return 'native'; };
  navigator.userActivation = { isActive: options.active !== false };
  const window: Record<string, unknown> = {
    NativeKit: {
      notifications: {
        request: result('notifications.request', { display: options.display ?? 'granted' }),
        schedule: result('notifications.schedule', { scheduled: true }),
        cancel: result('notifications.cancel', undefined),
      },
      share: { show: result('share.show', { completed: true }) },
      haptics: { vibrate: result('haptics.vibrate', undefined) },
    },
  };
  if (options.notification) window.Notification = 'native';
  const context: Record<string, unknown> = {
    window, navigator, Navigator, EventTarget, Event, DOMException, URL, Promise, queueMicrotask,
    location: { href: 'https://app.example/' },
  };
  runInNewContext(webApiShimSource(), context);
  return { window, navigator: navigator as any, calls };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('web API shims', () => {
  it('documents what it shims and what it skips', () => {
    expect(WEB_API_SHIMS).toContain('Notification');
    expect(Object.keys(WEB_API_SHIM_SKIPPED).sort()).toEqual(['PaymentRequest', 'PushManager', 'SharedWorker', 'navigator.gpu', 'navigator.hid', 'navigator.serial', 'navigator.usb']);
    for (const name of Object.keys(WEB_API_SHIM_SKIPPED)) expect(WEB_API_SHIMS).not.toContain(name);
  });

  it('is part of the mini-app bootstrap', () => {
    expect(read('bridge/app-browser.ts')).toContain('${webApiShimSource()}');
  });

  it('Notification asks through notifications.request and shows through notifications.schedule', async () => {
    const { window, calls } = sandbox();
    const N = window.Notification as any;
    expect(N.permission).toBe('default');
    expect(await N.requestPermission()).toBe('granted');
    expect(N.permission).toBe('granted');
    let shown = false;
    const n = new N('Hello', { body: 'World', tag: 't1' });
    n.onshow = () => { shown = true; };
    await flush();
    expect(shown).toBe(true);
    const schedule = calls.find((c) => c.method === 'notifications.schedule');
    expect(schedule?.args[0]).toEqual([{ id: 'web-tag-t1', title: 'Hello', body: 'World', sound: 'default' }]);
    n.close();
    await flush();
    expect(calls.find((c) => c.method === 'notifications.cancel')?.args[0]).toEqual(['web-tag-t1']);
  });

  it('Notification without permission fires error and schedules nothing', async () => {
    const { window, calls } = sandbox({ display: 'denied' });
    const N = window.Notification as any;
    expect(await N.requestPermission()).toBe('denied');
    let failed = false;
    const n = new N('x');
    n.onerror = () => { failed = true; };
    await flush();
    expect(failed).toBe(true);
    expect(calls.some((c) => c.method === 'notifications.schedule')).toBe(false);
  });

  it('navigator.share maps text and URLs to share.show and rejects invalid files', async () => {
    const { navigator, calls } = sandbox();
    expect(navigator.canShare({ url: 'https://example.com' })).toBe(true);
    expect(navigator.canShare({ files: [{}] })).toBe(false);
    expect(navigator.canShare({ url: 'javascript:alert(1)' })).toBe(false);
    await navigator.share({ title: 'T', text: 'x', url: '/p' });
    expect(calls.find((c) => c.method === 'share.show')?.args[0]).toEqual({ title: 'T', text: 'x', url: 'https://app.example/p' });
    // Files go through share.files (item 1); a non-File entry is invalid share data.
    await expect(navigator.share({ files: [{}] })).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('navigator.share needs a user gesture', async () => {
    const { navigator } = sandbox({ active: false });
    await expect(navigator.share({ text: 'x' })).rejects.toMatchObject({ name: 'NotAllowedError' });
  });

  it('never replaces an API the WebView already has', () => {
    const { window, navigator, calls } = sandbox({ share: true, vibrate: true, notification: true });
    expect(window.Notification).toBe('native');
    expect(navigator.vibrate()).toBe('native');
    expect(calls).toEqual([]);
  });

  it('navigator.vibrate falls back to haptics.vibrate when missing', async () => {
    const { navigator, calls } = sandbox();
    expect(navigator.vibrate([100, 50, 200])).toBe(true);
    await flush();
    expect(calls.find((c) => c.method === 'haptics.vibrate')?.args[0]).toEqual({ duration: 300 });
  });
});

describe('web API probe example', () => {
  it('lists the APIs the patch touches', () => {
    const page = read('examples/web-api-probe/index.html');
    for (const api of ['getUserMedia', 'geolocation', 'Notification', 'navigator.share', 'navigator.wakeLock', 'navigator.bluetooth', 'PushManager']) {
      expect(page).toContain(api);
    }
    const manifestJson = JSON.parse(read('examples/web-api-probe/nativekit.manifest.json'));
    expect(manifestJson.requestedCapabilities).toEqual(expect.arrayContaining(['microphone', 'notifications', 'sharing']));
  });
});
