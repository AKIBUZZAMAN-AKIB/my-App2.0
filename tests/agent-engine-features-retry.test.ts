import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

// The persistent shell preloads the agent frame before the native engine is initialized.
// A getEngineFeatures() read that fails then must not be cached as "no features", or every
// gated API (sub-agents first) reports "engine too old" until the app is killed.

const agent = vi.hoisted(() => ({
  initialized: false,
  getEngineFeatures: vi.fn(async function () {
    if (!agent.initialized) throw new Error('NativeAgent not initialized - call initialize() first');
    return { engineVersion: 'test', features: ['subagents'] };
  }),
  subagents: vi.fn(async ({ requestJson }: { requestJson: string }) => ({ echo: JSON.parse(requestJson) })),
}));

vi.mock('@capacitor/core', async (orig) => {
  const real: any = await orig();
  return { ...real, Capacitor: { ...real.Capacitor, isNativePlatform: () => true, getPlatform: () => 'android' } };
});
vi.mock('capacitor-native-agent', () => ({ NativeAgent: new Proxy(agent, {
  get: (target: any, key) => (key in target ? target[key] : vi.fn(async () => ({}))),
}) }));
vi.mock('@nativekit/custom-native', () => ({ NativeKitCustom: { addListener: vi.fn(async () => ({ remove: async () => undefined })) } }));

let NativeKit: any;

beforeAll(async () => {
  const config = JSON.parse(readFileSync(path.resolve(__dirname, '../app.config.json'), 'utf8'));
  const globals: Record<string, unknown> = {
    __NATIVEKIT_CONFIG__: config,
    window: globalThis,
    location: new URL('https://shell.test/index.html'),
    navigator: {},
    document: { readyState: 'complete', addEventListener: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  if (!globalThis.CustomEvent) {
    class TestCustomEvent<T = unknown> extends Event {
      detail: T;
      constructor(type: string, init?: CustomEventInit<T>) { super(type); this.detail = init?.detail as T; }
    }
    Object.assign(globalThis, { CustomEvent: TestCustomEvent });
  }
  await import('../bridge/nativekit');
  NativeKit = (globalThis as any).NativeKit;
});

describe('engine features read before the engine is initialized', () => {
  it('does not cache the failed read, so sub-agents work once the engine is ready', async () => {
    // Early read (preloaded frame): no engine yet, reported as no features, never rejects.
    expect(await NativeKit.agent.getEngineFeatures()).toMatchObject({ features: [] });
    // ...and the gate says the engine is starting, not that it is too old.
    await expect(NativeKit.agent.subagents({ action: 'list' })).rejects.toThrow(/still starting/);

    agent.initialized = true;
    expect(await NativeKit.agent.getEngineFeatures()).toMatchObject({ engineVersion: 'test', features: ['subagents'] });
    const out = await NativeKit.agent.subagents({ action: 'list' });
    expect(out.echo.action).toBe('list');

    // A good answer is cached: no new native read.
    const calls = agent.getEngineFeatures.mock.calls.length;
    await NativeKit.agent.subagents({ action: 'list' });
    expect(agent.getEngineFeatures.mock.calls.length).toBe(calls);
  });

  it('the agent page reads features only once the agent is ready', () => {
    const src = readFileSync(path.resolve(__dirname, '../tools/agent-html-src/10-subagents.js'), 'utf8');
    expect(src).not.toMatch(/^\s*engine\.load\(\)\.then\(sync, sync\);/m);
    expect(src).toContain('if (!runtime || runtime.ready || !engine.booted) engine.load().then(sync, sync);');
    expect(src).toContain('engine._loading = engine.booted;');
    const html = readFileSync(path.resolve(__dirname, '../www/agent.html'), 'utf8');
    expect(html).toContain('if (seq !== this._seq) return this.info;');
    // Boot settles engine.booted after it read the features, and when there is no engine.
    expect(html).toContain('if (!bridge.available || !this.ready) { engine._markBooted(); return; }');
    expect(html).toMatch(/await engine\.load\(true\);\n\s*engine\._markBooted\(\);/);
  });
});
