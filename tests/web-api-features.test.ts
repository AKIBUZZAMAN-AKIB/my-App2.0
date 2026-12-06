/**
 * Web-platform API features (WEB_API_TODO.md items 1-19): policy data, host validation and
 * the page shims, run in a VM context against a fake window.NativeKit.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webApiShimSource } from '../bridge/mini-app-web-shims';
import { WEB_API_POLICY_ITEMS } from '../bridge/web-api/policy';
import { MINI_APP_WEB_API_METHODS, MINI_APP_PROMPT_BY_DEFAULT_CAPABILITIES } from '../bridge/mini-app-native-policy';
import { APP_BROWSER_CAPABILITIES } from '../bridge/app-browser';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flush = () => new Promise((r) => setTimeout(r, 0));

type Call = { method: string; args: any[] };
/** Runs the page shims with a fake NativeKit. `results` maps a method to a value or a function of its args. */
function page(options: { results?: Record<string, any>; active?: boolean; caps?: any; extra?: Record<string, unknown>; navigatorExtra?: Record<string, unknown> } = {}) {
  const calls: Call[] = [];
  const listeners: Record<string, Array<(data: any) => void>> = {};
  class Navigator {}
  const navigator: any = new Navigator();
  navigator.userActivation = { isActive: options.active !== false };
  Object.assign(navigator, options.navigatorExtra ?? {});
  const kit = {
    call: (method: string, ...args: any[]) => {
      calls.push({ method, args });
      const value = options.results?.[method];
      if (value instanceof Error) return Promise.reject(value);
      return Promise.resolve(typeof value === 'function' ? value(...args) : value);
    },
    capabilities: () => Promise.resolve(options.caps ?? { appEnabled: true, capabilityDecisions: {}, methodDecisions: {} }),
    subscribe: (event: string, callback: (data: any) => void) => { (listeners[event] ||= []).push(callback); return Promise.resolve({ remove: () => { listeners[event] = (listeners[event] || []).filter((c) => c !== callback); } }); },
    share: { show: () => Promise.resolve({ completed: true }) },
    haptics: { vibrate: () => Promise.resolve() },
    notifications: { request: () => Promise.resolve({ display: 'granted' }), schedule: () => Promise.resolve(), cancel: () => Promise.resolve() },
  };
  const window: any = { NativeKit: kit, ...(options.extra ?? {}) };
  window.top = window;
  const document: any = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, documentElement: {} };
  const context: any = {
    window, navigator, Navigator, EventTarget, Event, DOMException, URL, Promise, queueMicrotask, TextEncoder, TextDecoder,
    Blob, File, ArrayBuffer, Uint8Array, DataView, atob, btoa, setTimeout, clearTimeout, console, document,
    location: { href: 'https://demo.nativekit.app/', origin: 'https://demo.nativekit.app' },
    screen: {},
  };
  window.document = document;
  runInNewContext(webApiShimSource(), context);
  const emit = (event: string, data: any) => { for (const callback of listeners[event] ?? []) callback(data); };
  return { window, navigator, calls, emit, context, listeners };
}

function policyItem(capability: string) {
  const item = WEB_API_POLICY_ITEMS.find((entry) => entry.capability === capability);
  if (!item) throw new Error(`no policy item ${capability}`);
  return item;
}

/** Every item: its own capability, prompt by default, known to the panel and the Java table. */
function expectPolicy(capability: string, entry: string) {
  const item = policyItem(capability);
  expect(item.methods[entry]?.kind ?? item.events?.[entry]?.kind).toBe('entry');
  expect(APP_BROWSER_CAPABILITIES).toContain(capability as any);
  expect(MINI_APP_PROMPT_BY_DEFAULT_CAPABILITIES).toContain(capability);
  expect(read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/MiniAppMethodCapabilities.java')).toContain(`"${capability}"`);
  expect(read('app.config.schema.json')).toContain(`"${capability}"`);
  if (item.methods[entry]) expect(MINI_APP_WEB_API_METHODS[entry]).toBe(capability);
}

void flush; void page;

describe('1. Share with files', () => {
  it('has its own capability that starts at ask', () => expectPolicy('shareFiles', 'share.files'));

  it('host validation keeps Chrome\'s type list and limits', async () => {
    const { validateShareFiles } = await import('../bridge/web-api/share-files');
    expect(validateShareFiles({ files: [{ name: 'a.png', type: 'image/png', data: 'AAAA' }] }).files[0].name).toBe('a.png');
    expect(() => validateShareFiles({ files: [{ name: 'a.exe', type: 'application/x-msdownload', data: '' }] })).toThrow(/cannot be shared/);
    expect(() => validateShareFiles({ files: [] })).toThrow();
    expect(() => validateShareFiles({ files: [{ name: '../x.png', type: 'image/png', data: '' }] })).toThrow();
  });

  it('canShare and share with files go to share.files', async () => {
    const { navigator, calls } = page({ results: { 'share.files': { completed: true } } });
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    expect(navigator.canShare({ files: [file] })).toBe(true);
    expect(navigator.canShare({ files: [new File(['x'], 'a.exe', { type: 'application/x-msdownload' })] })).toBe(false);
    await navigator.share({ files: [file], title: 'T' });
    const call = calls.find((c) => c.method === 'share.files');
    expect(call?.args[0].files[0]).toEqual({ name: 'note.txt', type: 'text/plain', data: btoa('hello') });
    await expect(navigator.share({ files: [new File(['x'], 'a.exe', { type: 'application/x-msdownload' })] })).rejects.toMatchObject({ name: 'NotAllowedError' });
  });

  it('needs user activation and maps cancel to AbortError', async () => {
    const file = new File(['x'], 'a.txt', { type: 'text/plain' });
    await expect(page({ active: false }).navigator.share({ files: [file] })).rejects.toMatchObject({ name: 'NotAllowedError' });
    const aborted = page({ results: { 'share.files': Object.assign(new Error('Share canceled'), { code: 'ABORTED' }) } });
    await expect(aborted.navigator.share({ files: [file] })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
