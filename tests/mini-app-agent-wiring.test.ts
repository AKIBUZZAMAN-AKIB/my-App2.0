// End to end on the host side: the ProFit package is installed (package verification), its
// nativekit.agent.json + SKILL.md are parsed, registerWithAgent() publishes the three tools to the
// native agent, and the agent's calls reach them. Also guards that the agent's chat page really
// calls registerWithAgent() (nothing did before).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { IDBKeyRange as FakeIDBKeyRange, indexedDB as fakeIndexedDB } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createAppBrowser } from '../bridge/app-browser';
import { localDate, parseAgentManifest, registerAgentTools } from '../bridge/mini-app-agent-tools';
import { STORE_TOOL_NAMES } from '../bridge/store-agent-tools';

Object.defineProperties(globalThis, {
  indexedDB: { configurable: true, value: fakeIndexedDB },
  IDBKeyRange: { configurable: true, value: FakeIDBKeyRange },
});

const EXAMPLE = 'examples/profit-mini-app';
const APP_ID = 'com.akib.profit';
const MANIFEST = readFileSync(join(EXAMPLE, 'nativekit.agent.json'), 'utf8');
const SKILL = readFileSync(join(EXAMPLE, 'SKILL.md'), 'utf8');

const config = () => ({
  enabled: true, maxApps: 100, maxPackageBytes: 8_388_608, maxFiles: 100, auditLogLimit: 100, maxRequestsPerMinute: 100,
  defaultCapabilities: [], allowDirectWebNetwork: false, urlMode: { enabled: false, allowedHosts: [] }, renderer: 'iframe',
  permissionPrompts: { enabled: true, requestTimeoutMs: 90_000, requestedCapabilityDefault: 'ask', unrequestedCapabilityDefault: 'block' },
  isolated: { enabled: false, stageChunkBytes: 262_144, androidMinApi: 28, hangTerminationDelayMs: 5_000 },
}) as any;

function nativeKitWithAgent() {
  const uiTools = new Map<string, any>();
  const registerUiTool = vi.fn(async (tool: any) => {
    uiTools.set(tool.name, tool);
    return { name: `ui__${tool.name}`, unregister: async () => { uiTools.delete(tool.name); } };
  });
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
    agent: { registerUiTool },
  };
  return { nativeKit, uiTools, registerUiTool };
}

function exampleFiles(dir = EXAMPLE, prefix = ''): Array<{ path: string; data: Uint8Array }> {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return exampleFiles(full, `${prefix}${name}/`);
    return [{ path: `${prefix}${name}`, data: new Uint8Array(readFileSync(full)) }];
  });
}

describe('mini-app agent tools reach the agent', () => {
  it('installs ProFit, registers miniapp_tools/miniapp_skill/miniapp_call (and the store tools) once, and the agent can call them', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: vi.fn(), dispatchEvent: vi.fn(), open: vi.fn() } });
    const { nativeKit, uiTools, registerUiTool } = nativeKitWithAgent();
    // The mini-app path on its own (the built-in ProFit page would otherwise take this appId).
    const host = createAppBrowser(nativeKit, { ...config(), builtinPageProviders: [] });
    const installed = await host.install({ files: exampleFiles() });
    expect(installed.id).toBe(APP_ID);

    // Concurrent calls (boot + a retry) share one registration.
    const [a, b] = await Promise.all([host.agentTools.registerWithAgent(), host.agentTools.registerWithAgent()]);
    expect(a).toEqual({ registered: true });
    expect(b).toEqual({ registered: true });
    // Three miniapp_* tools plus the five store_* tools, each registered exactly once.
    expect(registerUiTool).toHaveBeenCalledTimes(3 + STORE_TOOL_NAMES.length);
    expect([...uiTools.keys()]).toEqual(['miniapp_tools', 'miniapp_skill', 'miniapp_call', ...STORE_TOOL_NAMES]);
    expect(host.agentTools.isRegisteredWithAgent()).toBe(true);

    const listed = await uiTools.get('miniapp_tools').execute({}, {});
    expect(listed.tools.map((tool: any) => tool.tool)).toEqual(['profit.read', 'profit.logHabit', 'profit.removeLog', 'profit.addHabit', 'profit.analytics']);
    expect(listed.tools.every((tool: any) => tool.appId === APP_ID && tool.hasSkill)).toBe(true);
    expect(await uiTools.get('miniapp_skill').execute({ appId: APP_ID }, {})).toEqual({ skill: SKILL });

    // A call goes through the host's permission step; a denied write changes nothing.
    const asks: any[] = [];
    host.agentTools.setPermissionHandler(async (ask: any) => { asks.push(ask); return 'deny'; });
    const denied = await uiTools.get('miniapp_call').execute({ appId: APP_ID, tool: 'profit.logHabit', input: { habitId: 'h1', date: '2026-12-01', value: '1' } }, { sessionKey: 's1' });
    expect(denied).toMatchObject({ isError: true, structuredContent: { code: 'PERMISSION_DENIED' } });
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ appId: APP_ID, tool: 'profit.logHabit', access: 'write' });
    const audit = await host.agentTools.auditLog(10);
    expect(audit.some((entry: any) => entry.tool === 'profit.logHabit' && entry.decision === 'deny')).toBe(true);

    await host.agentTools.unregisterFromAgent();
    expect(uiTools.size).toBe(0);
    expect(host.agentTools.isRegisteredWithAgent()).toBe(false);
  });

  it('registers all three tools or none', async () => {
    const unregistered: string[] = [];
    const broker: any = { listTools: async () => [], getSkill: async () => '', call: async () => ({ ok: true }), undo: async () => ({ ok: true }) };
    await expect(registerAgentTools({
      register: async (tool) => {
        if (tool.name === 'miniapp_skill') throw new Error('engine refused');
        return { unregister: async () => { unregistered.push(tool.name); } };
      },
    }, broker)).rejects.toThrow('engine refused');
    expect(unregistered.sort()).toEqual(['miniapp_call', 'miniapp_tools']);
  });

  it('throws a clear error when the page has no native agent', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: vi.fn(), dispatchEvent: vi.fn(), open: vi.fn() } });
    const { nativeKit } = nativeKitWithAgent();
    delete nativeKit.agent;
    const host = createAppBrowser(nativeKit, config());
    await expect(host.agentTools.registerWithAgent()).rejects.toThrow('The native agent is not available');
  });
});

describe('the agent chat page calls registerWithAgent()', () => {
  const page = readFileSync('www/agent.html', 'utf8');
  const source = readFileSync('tools/agent-html-src/72-miniapp-tools.js', 'utf8');

  it('splices the 72-miniapp-tools module into www/agent.html unchanged', () => {
    const block = /\/\* @@BEGIN js:72-miniapp-tools \*\/\n([\s\S]*?)\/\* @@END js:72-miniapp-tools \*\//.exec(page);
    expect(block).not.toBeNull();
    expect(block![1].trim()).toBe(source.trim());
  });

  it('registers after boot, through appBrowser.agentTools, only with the uiTools feature', () => {
    expect(source).toMatch(/ChatRuntime\.prototype\.boot = async function bootMiniAppTools/);
    expect(source).toMatch(/kit\.appBrowser && kit\.appBrowser\.agentTools/);
    expect(source).toMatch(/host\(\)\.registerWithAgent\(\)/);
    expect(source).toMatch(/engine\.has\('uiTools'\)/);
    // The module runs before the App is created, so its boot wrapper is in place for the first boot.
    expect(page.indexOf('@@BEGIN js:72-miniapp-tools')).toBeLessThan(page.indexOf('const app = new App('));
  });
});

describe('a built-in page and an installed mini app with the same appId', () => {
  it('the built-in page wins; the mini app is listed as skipped with the reason', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: vi.fn(), dispatchEvent: vi.fn(), open: vi.fn() } });
    const { nativeKit, uiTools } = nativeKitWithAgent();
    const host = createAppBrowser(nativeKit, config());
    await host.install({ files: exampleFiles() });
    await host.agentTools.registerWithAgent();
    const listed = await uiTools.get('miniapp_tools').execute({}, {});
    const profit = listed.tools.filter((tool: any) => tool.appId === APP_ID);
    expect(profit.map((tool: any) => tool.tool)).toEqual(['profit.read', 'profit.logHabit', 'profit.removeLog', 'profit.addHabit', 'profit.analytics']);
    expect(profit.every((tool: any) => tool.source === 'builtin' && tool.page === 'profit.html')).toBe(true);
    expect(listed.skipped).toEqual([expect.objectContaining({ appId: APP_ID, source: 'miniapp', reason: expect.stringMatching(/built-in page provides com\.akib\.profit/) })]);
    const skill = await uiTools.get('miniapp_skill').execute({ appId: APP_ID }, {});
    expect(skill.skill).toBe(readFileSync('bridge/builtin-pages/profit/SKILL.md', 'utf8'));
    await host.agentTools.unregisterFromAgent();
  });
});

describe('ProFit manifest and SKILL.md agree with the app', () => {
  const manifest = parseAgentManifest(MANIFEST, APP_ID, SKILL);

  it('documents every tool, and only real tools', () => {
    const names = manifest.tools.map((tool) => tool.name);
    for (const name of names) expect(SKILL).toContain(`\`${name}\``);
    const mentioned = [...SKILL.matchAll(/`(profit\.[A-Za-z]+)`/g)].map((m) => m[1]);
    for (const name of mentioned) expect(names).toContain(name);
  });

  it('offers every habit type the app has (check, count, duration, clock)', () => {
    const add = manifest.tools.find((tool) => tool.name === 'profit.addHabit')!;
    expect((add.input as any).properties.type.enum).toEqual(['check', 'count', 'duration', 'clock']);
    const html = readFileSync(join(EXAMPLE, 'index.html'), 'utf8');
    for (const type of ['check', 'count', 'duration', 'clock']) expect(html).toContain(`'${type}'`);
  });

  it('the app answers the analytics tool topic', () => {
    const html = readFileSync(join(EXAMPLE, 'index.html'), 'utf8');
    expect(html).toContain("'agent.tool.profit.analytics'");
    expect(html).toContain("'profit.refresh'");
  });
});

describe('localDate', () => {
  it('uses the device calendar day, not the UTC day', () => {
    const now = new Date(2026, 11, 2, 0, 30).getTime(); // 00:30 local on Dec 2
    expect(localDate(now)).toBe('2026-12-02');
    const late = new Date(2026, 11, 1, 23, 59).getTime();
    expect(localDate(late)).toBe('2026-12-01');
  });
});
