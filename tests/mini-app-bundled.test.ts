// Reproduces the "miniapp_tools returned {tools: []}" report and checks the fix:
//  - with nothing installed in App Browser the agent gets an empty list AND the reason;
//  - the bundled ProFit package (www/bundled-apps/profit) is installed on registerWithAgent(),
//    so the agent sees profit.* tools without the user uploading anything.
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
    const host = createAppBrowser(nativeKit, config({ bundledAppsFetch: failingFetch }));
    await host.agentTools.registerWithAgent();
    const listed = await uiTools.get('miniapp_tools').execute({}, {});
    expect(listed.tools).toEqual([]);
    expect(listed.installedApps).toBe(0);
    expect(listed.hint).toMatch(/No mini-app package is installed/);
  });

  it('installs the bundled ProFit package so the agent sees profit.* tools', async () => {
    await freshDb();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: vi.fn(), dispatchEvent: vi.fn(), open: vi.fn() } });
    const { nativeKit, uiTools } = kit();
    const fromWww = async (path: string) => new Uint8Array(readFileSync(join('www', path)));
    const host = createAppBrowser(nativeKit, config({ bundledAppsFetch: fromWww }));
    await host.agentTools.registerWithAgent();
    const listed = await uiTools.get('miniapp_tools').execute({}, {});
    expect(listed.tools.map((t: any) => t.tool)).toEqual(['profit.read', 'profit.logHabit', 'profit.removeLog', 'profit.addHabit', 'profit.analytics']);
    const skill = await uiTools.get('miniapp_skill').execute({ appId: 'com.akib.profit' }, {});
    expect(skill.skill).toBe(readFileSync('www/bundled-apps/profit/SKILL.md', 'utf8'));
  });

  it('explains an installed app without nativekit.agent.json', async () => {
    await freshDb();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: vi.fn(), dispatchEvent: vi.fn(), open: vi.fn() } });
    const { nativeKit, uiTools } = kit();
    const host = createAppBrowser(nativeKit, config({ bundledAppsFetch: async () => { throw new Error('offline'); } }));
    await host.install({ files: [
      { path: 'nativekit.manifest.json', data: JSON.stringify({ id: 'com.test.plain', name: 'Plain', version: '1.0.0', entry: 'index.html', requestedCapabilities: [] }) },
      { path: 'index.html', data: '<!doctype html><p>hi</p>' },
    ] });
    await host.agentTools.registerWithAgent();
    const listed = await uiTools.get('miniapp_tools').execute({}, {});
    expect(listed.tools).toEqual([]);
    expect(listed.skipped).toEqual([{ appId: 'com.test.plain', name: 'Plain', reason: 'no nativekit.agent.json in the package' }]);
  });
});
