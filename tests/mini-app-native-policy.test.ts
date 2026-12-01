import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { APP_BROWSER_BOOTSTRAP_METHODS, APP_BROWSER_CAPABILITIES, createAppBrowserMethodTable } from '../bridge/app-browser';
import {
  MINI_APP_METHOD_CAPABILITIES,
  MINI_APP_POLICY_CAPABILITIES,
  MINI_APP_SUBSCRIPTION_CAPABILITIES,
  renderJavaMiniAppPolicyTables,
  renderSwiftMiniAppPolicyTables,
} from '../bridge/mini-app-native-policy';
import { createNativePolicyAuthority, legacyRestrictions } from '../bridge/mini-app-native-policy-client';

const ANDROID_DIR = 'plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser';
const IOS_DIR = 'plugins/isolated-browser/ios/Sources/NativeKitIsolatedBrowserPlugin';
const read = (path: string) => readFileSync(path, 'utf8');

describe('native mini-app policy tables', () => {
  it('covers every capability the bridge exposes', () => {
    expect([...MINI_APP_POLICY_CAPABILITIES].sort()).toEqual([...APP_BROWSER_CAPABILITIES].sort());
  });

  it('maps every broker method to the same capability as the JS method table', () => {
    const table = createAppBrowserMethodTable({ config: { features: {} } } as any);
    const source = read('bridge/app-browser.ts');
    for (const method of APP_BROWSER_BOOTSTRAP_METHODS) {
      let capability: string | undefined = table[method]?.capability;
      if (!capability) {
        // A few methods are attached by the manager rather than the shared method table.
        const escaped = method.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        capability = source.match(new RegExp(`methods\\['${escaped}'\\] = \\{[\\s\\S]{0,200}?capability: '([A-Za-z]+)'`))?.[1];
      }
      // miniUI / floatingUI / homeWidget .publish/.list/.get/.remove are registered in a loop
      // whose capability equals the group name (registerArtifactBrokerMethods).
      if (!capability && /^(miniUI|floatingUI|homeWidget)\.(publish|list|get|remove)$/.test(method)) capability = method.split('.')[0];
      expect(capability, method).toBeTruthy();
      expect(MINI_APP_METHOD_CAPABILITIES[method], method).toBe(capability);
    }
    for (const method of Object.keys(MINI_APP_METHOD_CAPABILITIES)) {
      expect(APP_BROWSER_BOOTSTRAP_METHODS, method).toContain(method);
    }
  });

  it('knows every subscription the bridge accepts', () => {
    const source = read('bridge/app-browser.ts');
    const literal = source.match(/const subscriptionMethods = new Set\(\[([^\]]+)\]\)/);
    expect(literal).toBeTruthy();
    const methods = literal![1].split(',').map((item) => item.trim().replace(/^'|'$/g, ''));
    const known = Object.keys(MINI_APP_SUBSCRIPTION_CAPABILITIES).map((event) => (event === 'location.watch' || event === 'http.stream' ? event : `events.${event}`));
    expect(known.sort()).toEqual(methods.sort());
  });

  it('generated Android and iOS tables are up to date', () => {
    expect(read(`${ANDROID_DIR}/MiniAppMethodCapabilities.java`)).toBe(renderJavaMiniAppPolicyTables());
    expect(read(`${IOS_DIR}/MiniAppMethodCapabilities.swift`)).toBe(renderSwiftMiniAppPolicyTables());
  });
});

describe('native policy enforcement wiring', () => {
  it('Android decides broker calls natively before notifying host JS', () => {
    const plugin = read(`${ANDROID_DIR}/NativeKitIsolatedBrowserPlugin.java`);
    const onRequest = plugin.slice(plugin.indexOf('@Override public void onRequest('), plugin.indexOf('private void gateRequest('));
    expect(onRequest).toContain('gateRequest(');
    expect(onRequest).not.toContain('notifyListeners');
    expect(plugin).toContain('MiniAppPolicyStore.decide(');
    expect(plugin).toContain('MiniAppPolicyStore.applyDecision(getContext(), appId, null, policyMethod, MiniAppPolicyStore.ALLOW)');
    const store = read(`${ANDROID_DIR}/MiniAppPolicyStore.java`);
    expect(store).toContain('AndroidKeyStore');
    expect(store).toContain('AES/GCM/NoPadding');
    expect(store).not.toMatch(/:\s*ALLOW\s*\)/); // register never defaults a capability to allow
  });

  it('iOS decides broker calls natively before notifying host JS', () => {
    const plugin = read(`${IOS_DIR}/NativeKitIsolatedBrowserPlugin.swift`);
    expect(plugin).toContain('self?.gateRequest(sessionId: sessionId');
    for (const method of ['policyRegister', 'policyGet', 'policySetDecision', 'policySetEnabled', 'authorizeCall']) {
      expect(plugin).toContain(`CAPPluginMethod(name: "${method}"`);
    }
    expect(read(`${IOS_DIR}/MiniAppPolicyStore.swift`)).toContain('kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly');
  });

  it('host JS only runs isolated calls that carry a native authorization', () => {
    const source = read('bridge/app-browser.ts');
    expect(source).toContain('const nativeGrant = nativePolicy.grantFromEvent(event);');
    expect(source).toContain('if (!nativeGrant) return;');
    expect(source).toContain('nativePolicy.acceptGrant(nativeGrant, method, capability)');
  });
});

describe('native policy client', () => {
  const app = { id: 'demo-app', integrity: 'sha256-a', manifest: { name: 'Demo', requestedCapabilities: ['camera'] } };
  const view = (overrides: Record<string, unknown> = {}) => ({ appId: 'demo-app', integrity: 'sha256-a', enabled: true, capabilityDecisions: { camera: 'ask' }, methodDecisions: {}, requested: ['camera'], failClosed: false, ...overrides });

  it('migrates only the restrictive parts of an IndexedDB policy', () => {
    expect(legacyRestrictions({ enabled: true, capabilityDecisions: { camera: 'allow', http: 'block' }, methodDecisions: { 'camera.getPhoto': 'allow', 'http.get': 'block' } }))
      .toEqual({ enabled: true, capabilityDecisions: { http: 'block' }, methodDecisions: { 'http.get': 'block' } });
  });

  it('registers on first read and passes legacy restrictions only', async () => {
    const plugin = { policyGet: vi.fn(async () => ({ policy: null })), policyRegister: vi.fn(async () => ({ policy: view() })) };
    const authority = createNativePolicyAuthority(plugin, () => true);
    const policy = await authority.read(app, { enabled: true, capabilityDecisions: { camera: 'allow' }, methodDecisions: {} });
    expect(policy.capabilityDecisions.camera).toBe('ask');
    expect(plugin.policyRegister).toHaveBeenCalledWith(expect.objectContaining({ legacy: { enabled: true, capabilityDecisions: {}, methodDecisions: {} } }));
  });

  it('turns a changed package off natively', async () => {
    const plugin = {
      policyGet: vi.fn(async () => ({ policy: view({ integrity: 'sha256-old' }) })),
      policyRegister: vi.fn(async () => ({ policy: view() })),
      policySetEnabled: vi.fn(async () => ({ policy: view({ enabled: false }) })),
    };
    const policy = await createNativePolicyAuthority(plugin, () => true).read(app);
    expect(plugin.policySetEnabled).toHaveBeenCalledWith({ appId: 'demo-app', appName: 'Demo', enabled: false });
    expect(policy.enabled).toBe(false);
  });

  it('rejects calls without a matching native grant', () => {
    const authority = createNativePolicyAuthority({}, () => true);
    expect(authority.grantFromEvent({ request: '{}' })).toBeUndefined();
    expect(authority.grantFromEvent({ authorization: 'control', policyMethod: 'camera.getPhoto', policyCapability: 'camera' })).toBeUndefined();
    expect(authority.grantFromEvent({ authorization: 'js_says_yes', policyMethod: 'camera.getPhoto', policyCapability: 'camera' })).toBeUndefined();
    const grant = authority.grantFromEvent({ authorization: 'allow_once', policyMethod: 'camera.getPhoto', policyCapability: 'camera' });
    expect(authority.acceptGrant(grant, 'camera.getPhoto', 'camera')).toBe('allow_once');
    expect(() => authority.acceptGrant(grant, 'location.current', 'location')).toThrow(/different call/);
    expect(() => authority.acceptGrant(undefined, 'camera.getPhoto', 'camera')).toThrow(/did not authorize/);
  });

  it('keeps the native error code when a change or call is declined', async () => {
    const plugin = {
      policySetDecision: vi.fn(async () => { throw Object.assign(new Error('not confirmed'), { code: 'POLICY_CHANGE_DECLINED' }); }),
      authorizeCall: vi.fn(async () => { throw Object.assign(new Error('blocked'), { code: 'POLICY_DENIED' }); }),
    };
    const authority = createNativePolicyAuthority(plugin, () => true);
    await expect(authority.setCapability(app, 'camera', 'allow')).rejects.toMatchObject({ code: 'POLICY_CHANGE_DECLINED' });
    await expect(authority.authorizeCall(app, 'camera.getPhoto', '')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });
});
