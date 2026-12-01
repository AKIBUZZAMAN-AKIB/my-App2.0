// Reproduces the "miniapp_tools returned {tools: []}" report and checks the fix:
//  - with no built-in page provider and nothing installed in App Browser the agent gets an
//    empty list AND the reason;
//  - the main app's built-in pages (ProFit, Calendar, Academic) offer their tools with nothing
//    installed in App Browser (ProFit no longer ships as a bundled mini app).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IDBKeyRange as FakeIDBKeyRange, indexedDB as fakeIndexedDB } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createAppBrowser } from '../bridge/app-browser';

Object.defineProperties(globalThis, {
  indexedDB: { configurable: true, value: fakeIndexedDB },
  IDBKeyRange: { configurable: true, value: FakeIDBKeyRange },
});

const config = (extra: Record<string, unknown> = {}) => ({
  enabled: true, maxApps: 100, maxPackageBytes: 8_388_608, maxFiles: 100, auditLogLimit: 100, maxRequestsPerMinute: 100,
  defaultCapabilities: [], allowDirectWebNetwork: false, urlMode: { enabled: false, allowedHosts: [] }, renderer: 'iframe',
  permissionPrompts: { enabled: true, requestTimeoutMs: 90_000, requestedCapabilityDefault: 'ask', unrequestedCapabilityDefault: 'block' },
  isolated: { enabled: false, stageChunkBytes: 262_144, androidMinApi: 28, hangTerminationDelayMs: 5_000 },
  ...extra,
}) as any;

function kit() {
  const uiTools = new Map<string, any>();
  const prefs = new Map<string, string>();
  const nativeKit: any = {
    isNative: false,
    config: { features: { filesystem: false, localNotifications: false, advancedAlarms: false }, backgroundRunner: { defaultSyncUrl: '' } },
    preferences: {
      keys: vi.fn(async () => ({ keys: [...prefs.keys()] })),
      get: vi.fn(async (key: string) => prefs.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => { prefs.set(key, value); }),
      remove: vi.fn(async (key: string) => { prefs.delete(key); }),
    },
    secureStorage: { remove: vi.fn(async () => undefined) },
    sqlite: { delete: vi.fn(async () => undefined) },
    backgroundLocation: { status: vi.fn(async () => ({ running: false })), stop: vi.fn(async () => undefined) },
    notifications: { pending: vi.fn(async () => ({ notifications: [] })), delivered: vi.fn(async () => ({ notifications: [] })), cancel: vi.fn(), removeDelivered: vi.fn() },
    alarms: { list: vi.fn(async () => ({ alarms: [] })), cancel: vi.fn() },
    agent: { registerUiTool: vi.fn(async (tool: any) => { uiTools.set(tool.name, tool); return { unregister: async () => { uiTools.delete(tool.name); } }; }) },
  };
  return { nativeKit, uiTools };
}

const freshDb = () => new Promise<void>((resolve) => { const r = fakeIndexedDB.deleteDatabase('nativekit-app-browser-v1'); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });

describe('mini-app tools when nothing is installed', () => {
  it('empty list now carries the reason (this is the bug the user saw)', async () => {
    await freshDb();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: vi.fn(), dispatchEvent: vi.fn(), open: vi.fn() } });
    const { nativeKit, uiTools } = kit();
    const failingFetch = async () => { throw new Error('offline'); };
    const host = createAppBrowser(nativeKit, config({ bundledAppsFetch: failingFetch, builtinPageProviders: [] }));
    await host.agentTools.registerWithAgent();
    const listed = await uiTools.get('miniapp_tools').execute({}, {});
    expect(listed.tools).toEqual([]);
    expect(listed.installedApps).toBe(0);
    expect(listed.builtinPages).toBe(0);
    expect(listed.hint).toMatch(/No built-in page offers agent tools and no mini-app package is installed/);
  });

  it('the built-in pages offer their tools with nothing installed in App Browser', async () => {
    await freshDb();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: vi.fn(), dispatchEvent: vi.fn(), open: vi.fn() } });
    const { nativeKit, uiTools } = kit();
    const fetched: string[] = [];
    const host = createAppBrowser(nativeKit, config({ bundledAppsFetch: async (path: string) => { fetched.push(path); throw new Error('offline'); } }));
    await host.agentTools.registerWithAgent();
    expect(fetched).toEqual([]); // no bundled mini app any more
    const listed = await uiTools.get('miniapp_tools').execute({}, {});
    expect(listed.tools.filter((t: any) => t.appId === 'com.akib.profit').map((t: any) => t.tool)).toEqual(['profit.read', 'profit.logHabit', 'profit.removeLog', 'profit.addHabit', 'profit.analytics']);
    expect(listed.tools.every((t: any) => t.source === 'builtin' && typeof t.page === 'string')).toBe(true);
    expect([...new Set(listed.tools.map((t: any) => t.appId))]).toEqual(['com.akib.profit', 'com.akib.calendar', 'com.akib.academic']);
    expect(listed.skipped).toBeUndefined();
    const skill = await uiTools.get('miniapp_skill').execute({ appId: 'com.akib.profit' }, {});
    expect(skill.skill).toBe(readFileSync('bridge/builtin-pages/profit/SKILL.md', 'utf8'));
  });

  it('explains an installed app without nativekit.agent.json', async () => {
    await freshDb();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: vi.fn(), dispatchEvent: vi.fn(), open: vi.fn() } });
    const { nativeKit, uiTools } = kit();
    const host = createAppBrowser(nativeKit, config({ bundledAppsFetch: async () => { throw new Error('offline'); }, builtinPageProviders: [] }));
    await host.install({ files: [
      { path: 'nativekit.manifest.json', data: JSON.stringify({ id: 'com.test.plain', name: 'Plain', version: '1.0.0', entry: 'index.html', requestedCapabilities: [] }) },
      { path: 'index.html', data: '<!doctype html><p>hi</p>' },
    ] });
    await host.agentTools.registerWithAgent();
    const listed = await uiTools.get('miniapp_tools').execute({}, {});
    expect(listed.tools).toEqual([]);
    expect(listed.skipped).toEqual([{ appId: 'com.test.plain', name: 'Plain', source: 'miniapp', reason: 'no nativekit.agent.json in the package' }]);
    expect(listed.installedApps).toBe(1);
  });
});
