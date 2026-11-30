import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildMiniAppPanelSnapshot, CAPABILITY_LABELS, parseMiniAppPanelRequest } from '../bridge/mini-app-panel';
import { APP_BROWSER_CAPABILITIES } from '../bridge/app-browser';

const read = (path: string) => readFileSync(resolve(__dirname, '..', path), 'utf8');

function input(overrides: Record<string, any> = {}) {
  return {
    app: {
      id: 'com.example.todo', integrity: 'sha256-abcdefghijklmnopqrstuvwxyz0123456789', installedAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-02T10:00:00.000Z', totalBytes: 2048, fileCount: 3,
      manifest: { name: 'Todo', version: '1.2.0', description: 'Lists', requestedCapabilities: ['camera'], allowedHosts: ['api.example.com'] },
    },
    renderer: 'isolated',
    policy: { enabled: true, capabilityDecisions: { camera: 'ask', location: 'block' }, methodDecisions: { 'camera.pick': 'allow' }, allowedHosts: ['api.example.com'], networkMode: 'hosts' },
    capabilities: ['camera', 'location'],
    methodCapabilities: { 'camera.pick': 'camera', 'camera.capture': 'camera', 'location.current': 'location' },
    effective: (method: string) => (method === 'camera.pick' ? 'allow' : 'ask'),
    audit: [
      { method: 'camera.pick', capability: 'camera', outcome: 'success', timestamp: '2026-11-30T10:00:00.000Z', durationMs: 12 },
      { method: 'location.current', capability: 'location', outcome: 'denied', timestamp: '2026-11-30T11:00:00.000Z', durationMs: 1, error: 'Permission denied' },
    ],
    auditLimit: 500,
    netUsage: { count: 7, hosts: { 'api.example.com': 5, 'cdn.example.com': 2 } },
    usage: { storage: { preferenceKeys: 2, secureStorageKeys: 1, databases: 0, filesystem: { bytes: 4096, files: 2 } }, scheduled: { notifications: null, alarms: null }, active: { subscriptions: 1 } },
    ...overrides,
  } as any;
}

describe('mini app control panel model', () => {
  it('labels every bridge capability', () => {
    for (const capability of APP_BROWSER_CAPABILITIES) expect(CAPABILITY_LABELS[capability], capability).toBeTruthy();
  });

  it('builds a snapshot from the real policy, audit, net stats and usage', () => {
    const snap = buildMiniAppPanelSnapshot(input());
    expect(snap.app).toMatchObject({ id: 'com.example.todo', name: 'Todo', version: '1.2.0', renderer: 'isolated' });
    const camera = snap.capabilities.find((c: any) => c.id === 'camera');
    expect(camera).toMatchObject({ decision: 'ask', requested: true, calls: 1 });
    expect(camera.methods).toEqual([
      { method: 'camera.capture', decision: 'inherit', effective: 'ask', calls: 0 },
      { method: 'camera.pick', decision: 'allow', effective: 'allow', calls: 1 },
    ]);
    expect(snap.capabilities[0].id).toBe('camera'); // requested first
    expect(snap.network).toMatchObject({ mode: 'hosts', modeFromDefault: true, totalRequests: 7 });
    expect(snap.network.hosts).toEqual([{ host: 'api.example.com', count: 5 }, { host: 'cdn.example.com', count: 2 }]);
    expect(snap.audit.total).toBe(2);
    expect(snap.audit.entries[0]).toMatchObject({ method: 'location.current', outcomeLabel: 'Denied', error: 'Permission denied' });
    expect(snap.storage.ok).toBe(true);
    expect(snap.storage.rows[0]).toEqual({ label: 'Files', value: '4.0 KB in 2 files' });
  });

  it('shows every method as blocked when the app is disabled', () => {
    const snap = buildMiniAppPanelSnapshot(input({ policy: { ...input().policy, enabled: false } }));
    expect(snap.enabled).toBe(false);
    expect(snap.capabilities.flatMap((c: any) => c.methods).every((m: any) => m.effective === 'block')).toBe(true);
  });

  it('reports storage errors instead of zeros', () => {
    const snap = buildMiniAppPanelSnapshot(input({ usage: null, usageError: 'boom' }));
    expect(snap.storage).toEqual({ ok: false, error: 'boom' });
  });

  it('validates panel requests from the native UI', () => {
    expect(parseMiniAppPanelRequest('snapshot', '')).toEqual({ action: 'snapshot' });
    expect(parseMiniAppPanelRequest('setCapability', '{"capability":"camera","decision":"block"}')).toEqual({ action: 'setCapability', capability: 'camera', decision: 'block' });
    expect(parseMiniAppPanelRequest('setMethod', { method: 'camera.pick', decision: 'inherit' })).toEqual({ action: 'setMethod', method: 'camera.pick', decision: 'inherit' });
    expect(parseMiniAppPanelRequest('setNetworkMode', { mode: 'sandboxed' })).toEqual({ action: 'setNetworkMode', mode: 'sandboxed' });
    expect(() => parseMiniAppPanelRequest('eval', {})).toThrow();
    expect(() => parseMiniAppPanelRequest('setCapability', { capability: 'camera', decision: 'yes' })).toThrow();
    expect(() => parseMiniAppPanelRequest('setNetworkMode', { mode: 'open' })).toThrow();
    expect(() => parseMiniAppPanelRequest('setCapability', '{not json')).toThrow();
  });
});

describe('mini app control panel wiring', () => {
  const bridge = read('bridge/app-browser.ts');
  it('applies panel changes through the enforced policy functions', () => {
    expect(bridge).toContain("addListener('isolatedBrowserPanelRequest'");
    expect(bridge).toMatch(/case 'setCapability':[\s\S]*?await setCapabilityDecision\(/);
    expect(bridge).toMatch(/case 'setMethod':[\s\S]*?await setMethodDecision\(/);
    expect(bridge).toMatch(/case 'setNetworkMode':[\s\S]*?await setNetworkMode\(/);
    expect(bridge).toMatch(/case 'clearData':[\s\S]*?await clearAppDataFromPanel\(/);
    expect(bridge).toMatch(/async function clearAppDataFromPanel[\s\S]*?await cleanupApp\(appId\)/);
  });

  it('routes the native panel through the trusted host, never the mini-app channel', () => {
    const broker = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/IsolatedBrowserBrokerService.java');
    expect(broker).toContain('MSG_PANEL_OPEN');
    expect(broker).toMatch(/onPanelOpen\(record\.sessionId, record\.appId\)/);
    expect(broker).not.toContain('onPanelRequest(');
    const plugin = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/NativeKitIsolatedBrowserPlugin.java');
    expect(plugin).toContain('public void panelResponse(PluginCall call)');
    expect(plugin).toContain('"isolatedBrowserPanelRequest"');
    expect(plugin).toContain('event.put("source", "host")');
    expect(bridge).toContain('isHostPanelRequest(event, session)');
  });

  it('styles the mini app toolbar without the default Button drawable', () => {
    const activity = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/IsolatedBrowserActivity.java');
    expect(activity).not.toMatch(/new Button\(/);
    expect(activity).not.toContain('Color.rgb(7, 17, 31)');
    expect(activity).toContain('BrowserTheme.system(this)');
    expect(activity).toContain('"App info and permissions"');
  });
});

describe('mini app close lifecycle', () => {
  for (const page of ['www/store.html', 'www/more.html']) {
    it(`${page} opens no web shell for the native renderer and drops it on native close`, () => {
      const html = read(page);
      expect(html).toMatch(/renderer === 'isolated'\) return/);
      expect(html).toMatch(/\['closed', 'processGone', 'rendererGone'\]\.includes\(d\.state\)/);
      expect(html).toContain("document.createElement('div')");
    });
  }
});
