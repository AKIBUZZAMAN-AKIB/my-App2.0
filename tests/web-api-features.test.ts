/**
 * Web-platform API features (WEB_API_TODO.md items 1-19): policy data, host validation and
 * the page shims, run in a VM context against a fake window.NativeKit.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webApiShimSource } from '../bridge/mini-app-web-shims';
import { WEB_API_POLICY_ITEMS } from '../bridge/web-api/policy';
import { MINI_APP_WEB_API_METHODS, MINI_APP_PROMPT_BY_DEFAULT_CAPABILITIES } from '../bridge/mini-app-native-policy';
import { APP_BROWSER_CAPABILITIES } from '../bridge/app-browser';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flush = () => new Promise((r) => setTimeout(r, 0));

type Call = { method: string; args: any[] };
/** Runs the page shims with a fake NativeKit. `results` maps a method to a value or a function of its args. */
function page(options: { results?: Record<string, any>; active?: boolean; caps?: any; extra?: Record<string, unknown>; navigatorExtra?: Record<string, unknown>; screen?: any } = {}) {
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
    screen: options.screen ?? {},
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
    const { navigator, calls } = page({ results: { 'share.files': { completed: true }, 'share.stage': { stage: 's1', bytes: 5 } } });
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    expect(navigator.canShare({ files: [file] })).toBe(true);
    expect(navigator.canShare({ files: [new File(['x'], 'a.exe', { type: 'application/x-msdownload' })] })).toBe(false);
    await navigator.share({ files: [file], title: 'T' });
    // The bytes are staged first (one broker message is too small for 8 MiB of base64).
    expect(calls.filter((c) => c.method === 'share.stage').map((c) => c.args[0])).toEqual([{ op: 'begin' }, { op: 'append', stage: 's1', data: btoa('hello') }]);
    const call = calls.find((c) => c.method === 'share.files');
    expect(call?.args[0].files[0]).toEqual({ name: 'note.txt', type: 'text/plain', stage: 's1' });
    await expect(navigator.share({ files: [new File(['x'], 'a.exe', { type: 'application/x-msdownload' })] })).rejects.toMatchObject({ name: 'NotAllowedError' });
  });

  it('needs user activation and maps cancel to AbortError', async () => {
    const file = new File(['x'], 'a.txt', { type: 'text/plain' });
    await expect(page({ active: false }).navigator.share({ files: [file] })).rejects.toMatchObject({ name: 'NotAllowedError' });
    const aborted = page({ results: { 'share.stage': { stage: 's1' }, 'share.files': Object.assign(new Error('Share canceled'), { code: 'ABORTED' }) } });
    await expect(aborted.navigator.share({ files: [file] })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('1b. Share staging (host)', () => {
  const session = () => ({ id: 'S', app: { id: 'demo' }, handles: new Map() }) as any;

  it('joins staged chunks into the file bytes and consumes the stage', async () => {
    const { shareStage, resolveStagedFiles } = await import('../bridge/web-api/share-files');
    const s = session();
    const { stage } = shareStage(s, { op: 'begin' });
    shareStage(s, { op: 'append', stage, data: btoa('abc') });
    shareStage(s, { op: 'append', stage, data: btoa('de') });
    const resolved = resolveStagedFiles(s, { files: [{ name: 'a.txt', type: 'text/plain', stage }] });
    expect(atob(resolved.files[0].data)).toBe('abcde');
    expect(() => resolveStagedFiles(s, { files: [{ name: 'a.txt', type: 'text/plain', stage }] })).toThrow();
  });

  it('rejects non-base64 data, data after padding and more than the total limit', async () => {
    const { shareStage, SHARE_FILE_MAX_TOTAL_BYTES, SHARE_STAGE_CHUNK_BYTES } = await import('../bridge/web-api/share-files');
    const s = session();
    const { stage } = shareStage(s, { op: 'begin' });
    expect(() => shareStage(s, { op: 'append', stage, data: '***' })).toThrow();
    shareStage(s, { op: 'append', stage, data: btoa('a') });
    expect(() => shareStage(s, { op: 'append', stage, data: btoa('b') })).toThrow(/padded/);
    const big = session();
    const chunk = 'A'.repeat(Math.ceil(SHARE_STAGE_CHUNK_BYTES / 3) * 4);
    const { stage: bigStage } = shareStage(big, { op: 'begin' });
    expect(() => { for (let i = 0; i * SHARE_STAGE_CHUNK_BYTES <= SHARE_FILE_MAX_TOTAL_BYTES; i++) shareStage(big, { op: 'append', stage: bigStage, data: chunk }); }).toThrow(/too large/);
  });
});

describe('2. Network Information', () => {
  it('has its own capability that starts at ask', () => expectPolicy('networkInformation', 'networkInformation.change'));

  it('normalizes the host status and never invents an effectiveType', async () => {
    const { connectionInfo } = await import('../bridge/web-api/network-information');
    expect(connectionInfo({ connected: true, connectionType: 'wifi' }, { type: 'wifi', downlinkKbps: 12_345, saveData: true })).toEqual({ online: true, type: 'wifi', effectiveType: '4g', downlink: 12.35, saveData: true });
    expect(connectionInfo({ connected: true, connectionType: 'cellular' })).toEqual({ online: true, type: 'cellular', saveData: false });
    expect(connectionInfo({ connected: false, connectionType: 'wifi' })).toMatchObject({ online: false, type: 'none', effectiveType: 'slow-2g', downlink: 0 });
    expect(connectionInfo({ connected: true, connectionType: 'weird' }).type).toBe('unknown');
  });

  it('installs navigator.connection only where it is missing and fires change/online/offline', async () => {
    const { navigator, window, emit } = page();
    const changes: string[] = [];
    navigator.connection.addEventListener('change', () => changes.push(navigator.connection.type));
    await flush(); await flush();
    emit('networkInformation.change', { online: true, type: 'wifi', effectiveType: '4g', downlink: 10, saveData: false });
    expect(navigator.connection.type).toBe('wifi');
    expect(navigator.connection.effectiveType).toBe('4g');
    expect(navigator.connection.downlink).toBe(10);
    emit('networkInformation.change', { online: true, type: 'cellular', saveData: true });
    expect(changes).toEqual(['cellular']);
    expect(navigator.connection.saveData).toBe(true);
    const real = { type: 'wifi' };
    const kept = page({ navigatorExtra: { connection: real, onLine: true } });
    expect(kept.navigator.connection).toBe(real);
  });
});

describe('3. StorageManager', () => {
  it('has its own capability that starts at ask', () => expectPolicy('storageManager', 'storageManager.persist'));

  it('estimate reports the sandbox, persist resolves false on refusal', async () => {
    const ok = page({ results: { 'storageManager.estimate': { usage: 1234, quota: 64 * 1024 * 1024 }, 'storageManager.persist': true, 'storageManager.persisted': true } });
    await expect(ok.navigator.storage.estimate()).resolves.toEqual({ usage: 1234, quota: 64 * 1024 * 1024 });
    await expect(ok.navigator.storage.persist()).resolves.toBe(true);
    await expect(ok.navigator.storage.persisted()).resolves.toBe(true);
    const denied = page({ results: { 'storageManager.persist': Object.assign(new Error('denied'), { code: 'USER_DENIED' }) } });
    await expect(denied.navigator.storage.persist()).resolves.toBe(false);
  });
});

describe('4. File System Access', () => {
  it('has its own capability that starts at ask', () => {
    expectPolicy('fileSystemAccess', 'fileSystem.showOpenFilePicker');
    expectPolicy('fileSystemAccess', 'fileSystem.showSaveFilePicker');
    expectPolicy('fileSystemAccess', 'fileSystem.showDirectoryPicker');
  });

  it('validates picker types and entry names like the spec', async () => {
    const { pickerMimeTypes, validEntryName } = await import('../bridge/web-api/file-system-access');
    expect(pickerMimeTypes([{ description: 'Images', accept: { 'image/*': ['.png', '.jpg'] } }, { accept: { 'text/plain': '.txt' } }])).toEqual(['image/*', 'text/plain']);
    expect(() => pickerMimeTypes([{ accept: { 'not a mime': ['.x'] } }])).toThrow();
    expect(() => pickerMimeTypes([{ accept: { 'text/plain': ['txt'] } }])).toThrow();
    expect(validEntryName('notes.md')).toBe('notes.md');
    for (const bad of ['', '.', '..', 'a/b', 'a\\b']) expect(() => validEntryName(bad)).toThrow();
  });

  it('needs user activation and maps cancel to AbortError', async () => {
    await expect(page({ active: false }).window.showOpenFilePicker()).rejects.toMatchObject({ name: 'SecurityError' });
    const aborted = page({ results: { 'fileSystem.showOpenFilePicker': Object.assign(new Error('The user aborted a request.'), { code: 'ABORTED' }) } });
    await expect(aborted.window.showOpenFilePicker()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reads a picked file in chunks and lists a folder', async () => {
    const { window, calls } = page({ results: {
      'fileSystem.showOpenFilePicker': [{ handle: 'h1', name: 'a.txt', kind: 'file', key: 'k1', writable: false }],
      'fileSystem.read': (options: any) => options.offset === 0 ? { data: btoa('hello'), size: 5, type: 'text/plain', lastModified: 1 } : { data: '', size: 5 },
      'fileSystem.showDirectoryPicker': [{ handle: 'd1', name: 'docs', kind: 'directory', key: 'k2', writable: true }],
      'fileSystem.list': { entries: [{ name: 'x.md', kind: 'file' }, { name: 'sub', kind: 'directory' }], done: true },
    } });
    const [handle] = await window.showOpenFilePicker({ types: [{ accept: { 'text/plain': ['.txt'] } }] });
    expect(handle.kind).toBe('file');
    expect(handle).toBeInstanceOf(window.FileSystemFileHandle);
    const file = await handle.getFile();
    expect(await file.text()).toBe('hello');
    expect(file.type).toBe('text/plain');
    await expect(handle.queryPermission({ mode: 'readwrite' })).resolves.toBe('prompt');
    const dir = await window.showDirectoryPicker();
    const names: string[] = [];
    for await (const [name, child] of dir.entries()) names.push(`${name}:${child.kind}`);
    expect(names).toEqual(['x.md:file', 'sub:directory']);
    expect(calls.find((c) => c.method === 'fileSystem.list')?.args[0]).toEqual({ handle: 'd1', offset: 0 });
  });

  it('writes through a writer that commits only on close', async () => {
    const { window, calls } = page({ results: {
      'fileSystem.showSaveFilePicker': [{ handle: 'h2', name: 'out.txt', kind: 'file', key: 'k3', writable: true }],
      'fileSystem.write': (options: any) => options.op === 'open' ? { writer: 'w1', size: 0 } : {},
    } });
    const handle = await window.showSaveFilePicker({ suggestedName: 'out.txt' });
    const writable = await handle.createWritable();
    await writable.write('abc');
    await writable.write({ type: 'write', position: 1, data: 'Z' });
    await writable.truncate(2);
    await writable.close();
    const ops = calls.filter((c) => c.method === 'fileSystem.write').map((c) => c.args[0]);
    expect(ops.map((o) => o.op)).toEqual(['open', 'write', 'write', 'truncate', 'close']);
    expect(ops[1]).toMatchObject({ position: 0, data: btoa('abc') });
    expect(ops[2]).toMatchObject({ position: 1, data: btoa('Z') });
    await expect(writable.write('x')).rejects.toThrow();
  });
});

describe('5. Push + Background Sync (NativeKit events)', () => {
  it('have their own capabilities that start at ask', () => {
    expectPolicy('webPush', 'webPush.subscribe');
    expectPolicy('backgroundSync', 'backgroundSync.register');
  });

  it('webPush.subscribe needs activation and returns a subscription without Web Push keys', async () => {
    await expect(page({ active: false }).window.NativeKit.webPush.subscribe()).rejects.toMatchObject({ name: 'NotAllowedError' });
    const { window, emit } = page({ results: { 'webPush.subscribe': { endpoint: 'fcm:T', token: 'T', appId: 'demo', expirationTime: null } } });
    const subscription = await window.NativeKit.webPush.subscribe();
    expect(subscription.endpoint).toBe('fcm:T');
    expect(subscription.getKey('p256dh')).toBeNull();
    const messages: any[] = [];
    await window.NativeKit.webPush.onMessage((m: any) => messages.push(m));
    emit('webPush.message', { id: '1', data: { a: 'b' } });
    expect(messages).toEqual([{ id: '1', data: { a: 'b' } }]);
  });

  it('backgroundSync validates tags and routes sync events', async () => {
    const { validSyncTag } = await import('../bridge/web-api/push-sync');
    expect(validSyncTag('outbox')).toBe('outbox');
    expect(() => validSyncTag('')).toThrow();
    const { window, emit, calls } = page({ results: { 'backgroundSync.register': {}, 'backgroundSync.getTags': ['outbox'] } });
    const fired: string[] = [];
    await window.NativeKit.backgroundSync.onSync((e: any) => fired.push(e.tag));
    await window.NativeKit.backgroundSync.register('outbox');
    expect(calls.find((c) => c.method === 'backgroundSync.register')?.args).toEqual(['outbox']);
    await expect(window.NativeKit.backgroundSync.getTags()).resolves.toEqual(['outbox']);
    emit('backgroundSync.sync', { tag: 'outbox', lastChance: true });
    expect(fired).toEqual(['outbox']);
  });

  it('a sync tag fires once the host is online', async () => {
    const { backgroundSyncFeature } = await import('../bridge/web-api/push-sync');
    const prefs = new Map<string, string>();
    let online = false;
    let onChange: ((s: any) => void) | undefined;
    const nativeKit = {
      preferences: { get: async (k: string) => prefs.get(k) ?? null, set: async (k: string, v: string) => { prefs.set(k, v); } },
      network: { status: async () => ({ connected: online }), onChange: async (cb: any) => { onChange = cb; return { remove: async () => undefined }; } },
    };
    const session = { id: 'S', renderer: 'isolated', app: { id: 'demo' }, handles: new Map(), closed: false } as any;
    const events: any[] = [];
    const listener = backgroundSyncFeature.listeners!(nativeKit, session, (e: any) => events.push(e), {})['backgroundSync.sync'];
    await listener.setup();
    await backgroundSyncFeature.methods!(nativeKit)['backgroundSync.register'].run({ app: session.app, session } as any, ['outbox']);
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toEqual([]);
    online = true;
    onChange?.({ connected: true });
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toEqual([{ tag: 'outbox', lastChance: true }]);
    expect(JSON.parse(prefs.get('nativekit.webApi.sync.demo')!)).toEqual([]);
  });
});

describe('6. SpeechRecognition', () => {
  it('has its own capability that starts at ask', () => expectPolicy('speechRecognition', 'speechRecognition.session'));

  it('fires the spec events and builds results', async () => {
    const { window, emit, calls } = page({ results: { 'speechRecognition.stop': {} } });
    const R = window.webkitSpeechRecognition;
    expect(R).toBe(window.SpeechRecognition);
    const recognition = new R();
    recognition.interimResults = true;
    const seen: string[] = [];
    const transcripts: string[] = [];
    for (const type of ['start', 'audiostart', 'speechstart', 'result', 'speechend', 'end']) recognition.addEventListener(type, (e: any) => { seen.push(type); if (type === 'result') transcripts.push(`${e.resultIndex}:${e.results[e.results.length - 1][0].transcript}:${e.results[e.results.length - 1].isFinal}`); });
    recognition.start();
    expect(() => recognition.start()).toThrow();
    await flush();
    emit('speechRecognition.session', { type: 'handle', handle: 'sp1' });
    emit('speechRecognition.session', { type: 'start' });
    emit('speechRecognition.session', { type: 'audiostart' });
    emit('speechRecognition.session', { type: 'speechstart' });
    emit('speechRecognition.session', { type: 'result', final: false, alternatives: [{ transcript: 'hel', confidence: 0 }] });
    recognition.stop();
    await flush(); // the prelude's call() reaches NativeKit.call one microtask later
    expect(calls.find((c) => c.method === 'speechRecognition.stop')?.args[0]).toEqual({ handle: 'sp1' });
    emit('speechRecognition.session', { type: 'result', final: true, alternatives: [{ transcript: 'hello', confidence: 0.9 }] });
    emit('speechRecognition.session', { type: 'speechend' });
    emit('speechRecognition.session', { type: 'end' });
    expect(seen).toEqual(['start', 'audiostart', 'speechstart', 'result', 'result', 'speechend', 'end']);
    expect(transcripts).toEqual(['0:hel:false', '0:hello:true']);
  });

  it('a refused subscription becomes error not-allowed then end', async () => {
    const { window } = page();
    window.NativeKit.subscribe = () => Promise.reject(Object.assign(new Error('denied'), { code: 'USER_DENIED' }));
    const recognition = new window.SpeechRecognition();
    const seen: string[] = [];
    recognition.onerror = null;
    recognition.addEventListener('error', (e: any) => seen.push(`error:${e.error}`));
    recognition.addEventListener('end', () => seen.push('end'));
    recognition.start();
    await flush(); await flush();
    expect(seen).toEqual(['error:not-allowed', 'end']);
  });

  it('NativeKit.voice exposes read-only status and the host pack sheet', async () => {
    const item = policyItem('speechRecognition');
    expect(item.methods['voice.status']?.kind).toBe('handle');
    expect(item.methods['voice.choosePack']?.kind).toBe('entry');
    expect(MINI_APP_WEB_API_METHODS['voice.status']).toBe('speechRecognition');
    expect(MINI_APP_WEB_API_METHODS['voice.choosePack']).toBe('speechRecognition');
    const status = { selectedPackId: 'bn', selectedLanguage: 'bn-BD', engineAvailable: false, offlineAvailable: false, packs: [] };
    const { window, calls } = page({ results: { 'voice.status': status, 'voice.choosePack': { ...status, cancelled: false } } });
    await expect(window.NativeKit.voice.status()).resolves.toEqual(status);
    await expect(window.NativeKit.voice.choosePack({ language: 'fr-FR' })).resolves.toMatchObject({ cancelled: false });
    expect(calls.map((c) => c.method)).toEqual(['voice.status', 'voice.choosePack']);
    expect(calls[1].args[0]).toEqual({ language: 'fr-FR' });
  });

  it('voice.choosePack needs user activation', async () => {
    const { window, calls } = page({ active: false });
    await expect(window.NativeKit.voice.choosePack()).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(calls).toEqual([]);
  });

  it('host maps lang tags strictly', async () => {
    const { speechLang } = await import('../bridge/web-api/speech-recognition');
    expect(speechLang('bn-BD')).toBe('bn-BD');
    expect(speechLang(undefined)).toBe('');
    expect(() => speechLang('bn BD')).toThrow();
  });
});

describe('7. speechSynthesis', () => {
  it('has its own capability that starts at ask', () => expectPolicy('speechSynthesis', 'speechSynthesis.utterance'));

  it('queues utterances one at a time and fires start/boundary/end', async () => {
    const { window, emit, listeners } = page({ results: { 'speechSynthesis.getVoices': [{ voiceURI: 'v1', name: 'v1', lang: 'en-US', localService: true, default: true }] } });
    const { speechSynthesis, SpeechSynthesisUtterance } = window;
    const first = new SpeechSynthesisUtterance('one two');
    const second = new SpeechSynthesisUtterance('three');
    const seen: string[] = [];
    for (const u of [first, second]) for (const type of ['start', 'boundary', 'end']) u.addEventListener(type, (e: any) => seen.push(`${u.text}:${type}:${e.charIndex}`));
    speechSynthesis.speak(first);
    speechSynthesis.speak(second);
    expect(speechSynthesis.speaking).toBe(true);
    expect(speechSynthesis.pending).toBe(true);
    await flush();
    expect(listeners['speechSynthesis.utterance']?.length).toBe(1);
    emit('speechSynthesis.utterance', { type: 'handle', handle: 't1' });
    emit('speechSynthesis.utterance', { type: 'start', charIndex: 0 });
    emit('speechSynthesis.utterance', { type: 'boundary', charIndex: 4, charLength: 3, name: 'word' });
    emit('speechSynthesis.utterance', { type: 'end', charIndex: 7 });
    await flush(); await flush();
    expect(listeners['speechSynthesis.utterance']?.length).toBe(1);
    emit('speechSynthesis.utterance', { type: 'start', charIndex: 0 });
    emit('speechSynthesis.utterance', { type: 'end', charIndex: 5 });
    expect(seen).toEqual(['one two:start:0', 'one two:boundary:4', 'one two:end:7', 'three:start:0', 'three:end:5']);
    speechSynthesis.getVoices();
    await flush();
    expect(speechSynthesis.getVoices().map((v: any) => v.name)).toEqual(['v1']);
  });

  it('cancel fires interrupted for the current one and canceled for the queue', async () => {
    const { window } = page();
    const { speechSynthesis, SpeechSynthesisUtterance } = window;
    const errors: string[] = [];
    const a = new SpeechSynthesisUtterance('a'); const b = new SpeechSynthesisUtterance('b');
    for (const u of [a, b]) u.addEventListener('error', (e: any) => errors.push(`${u.text}:${e.error}`));
    speechSynthesis.speak(a); speechSynthesis.speak(b);
    await flush();
    speechSynthesis.cancel();
    expect(errors).toEqual(['a:interrupted', 'b:canceled']);
    expect(speechSynthesis.speaking).toBe(false);
  });

  it('host clamps rate, pitch and volume to the spec ranges', async () => {
    const { clampNumber, MAX_UTTERANCE_CHARS } = await import('../bridge/web-api/speech-synthesis');
    expect(clampNumber(20, 0.1, 10, 1)).toBe(10);
    expect(clampNumber('x', 0, 2, 1)).toBe(1);
    expect(MAX_UTTERANCE_CHARS).toBe(32_767);
  });
});

describe('8. Screen Wake Lock', () => {
  it('has its own capability that starts at ask', () => expectPolicy('wakeLock', 'wakeLock.request'));

  it('falls back to the host when the WebView rejects and releases once', async () => {
    const real = { request: () => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })) };
    const p = page({ results: { 'wakeLock.request': { handle: 'h1', type: 'screen' }, 'wakeLock.release': {} }, navigatorExtra: { wakeLock: real } });
    const sentinel = await p.navigator.wakeLock.request('screen');
    expect(sentinel.type).toBe('screen');
    expect(sentinel.released).toBe(false);
    let released = 0;
    sentinel.onrelease = () => { released++; };
    await sentinel.release();
    await sentinel.release();
    expect(sentinel.released).toBe(true);
    expect(released).toBe(1);
    expect(p.calls.filter((c) => c.method === 'wakeLock.release')).toEqual([{ method: 'wakeLock.release', args: [{ handle: 'h1' }] }]);
  });

  it('rejects a bad type with TypeError and a hidden page with NotAllowedError', async () => {
    const p = page({ results: { 'wakeLock.request': { handle: 'h1' } } });
    await expect(p.navigator.wakeLock.request('cpu')).rejects.toMatchObject({ name: 'TypeError' });
    p.window.document.visibilityState = 'hidden';
    await expect(p.navigator.wakeLock.request('screen')).rejects.toMatchObject({ name: 'NotAllowedError' });
  });
});

describe('9. Media Session', () => {
  it('has its own capability that starts at ask', () => expectPolicy('mediaSession', 'mediaSession.actions'));

  it('validates actions and position state like the spec', async () => {
    const p = page();
    const session = p.navigator.mediaSession;
    expect(() => session.setActionHandler('rewind', () => {})).toThrow(/MediaSessionAction/);
    expect(() => session.setPositionState({ duration: -1 })).toThrow(/less than zero/);
    expect(() => session.setPositionState({ duration: 10, position: 11 })).toThrow(/greater than the duration/);
    expect(() => session.setPositionState({ duration: 10, position: 1, playbackRate: 0 })).toThrow(/zero/);
    session.setPositionState({ duration: 10, position: 5 });
  });

  it('starts the native session, pushes state and runs action handlers', async () => {
    const p = page({ results: { 'mediaSession.update': {} } });
    const session = p.navigator.mediaSession;
    const seen: any[] = [];
    session.setActionHandler('play', (details: any) => seen.push(details));
    session.metadata = new p.window.MediaMetadata({ title: 'Song', artist: 'Band', artwork: [{ src: 'cover.png' }] });
    session.playbackState = 'playing';
    await flush();
    p.emit('mediaSession.actions', { type: 'handle', handle: 'media_1' });
    await new Promise((r) => setTimeout(r, 5));
    const update = p.calls.filter((c) => c.method === 'mediaSession.update').at(-1)!;
    expect(update.args[0]).toMatchObject({ handle: 'media_1', metadata: { title: 'Song', artist: 'Band' }, playbackState: 'playing', actions: ['play'] });
    p.emit('mediaSession.actions', { type: 'action', action: 'play' });
    expect(seen).toEqual([{ action: 'play' }]);
  });

  it('host validates updates', async () => {
    const { normalizeMediaUpdate } = await import('../bridge/web-api/media-session');
    expect(normalizeMediaUpdate({ playbackState: 'playing', actions: ['play', 'bogus'], position: { duration: 10, position: 20 } })).toMatchObject({ state: 'playing', actions: ['play'], position: 10 });
    expect(() => normalizeMediaUpdate({ playbackState: 'loading' })).toThrow();
  });
});

describe('10. Screen Orientation lock', () => {
  it('has its own capability that starts at ask', () => expectPolicy('screenOrientation', 'screenOrientation.lock'));

  function orientationPage(realError: string | null) {
    const proto = { lock: (_type: string) => (realError ? Promise.reject(Object.assign(new Error(realError), { name: realError })) : Promise.resolve()), unlock() {} };
    const orientation = Object.create(proto);
    return page({ screen: { orientation }, results: { 'screenOrientation.lock': (o: any) => new Promise((r) => setTimeout(() => r(o), 5)), 'screenOrientation.unlock': {} } });
  }

  it('uses the real lock when it works and falls back only on NotSupportedError', async () => {
    const real = orientationPage(null);
    await real.context.screen.orientation.lock('portrait');
    expect(real.calls).toEqual([]);
    const fallback = orientationPage('NotSupportedError');
    await fallback.context.screen.orientation.lock('landscape');
    expect(fallback.calls[0]).toEqual({ method: 'screenOrientation.lock', args: [{ type: 'landscape' }] });
    fallback.context.screen.orientation.unlock();
    await flush();
    expect(fallback.calls.at(-1)!.method).toBe('screenOrientation.unlock');
    const other = orientationPage('SecurityError');
    await expect(other.context.screen.orientation.lock('landscape')).rejects.toMatchObject({ name: 'SecurityError' });
    expect(other.calls).toEqual([]);
  });

  it('rejects unknown types and aborts a pending lock', async () => {
    const p = orientationPage('NotSupportedError');
    await expect(p.context.screen.orientation.lock('sideways')).rejects.toMatchObject({ name: 'TypeError' });
    const first = p.context.screen.orientation.lock('landscape');
    const second = p.context.screen.orientation.lock('portrait');
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await second;
  });
});

describe('15. Picture-in-Picture', () => {
  it('has its own capability that starts at ask', () => expectPolicy('pictureInPicture', 'pictureInPicture.enter'));
});

describe('18. Web NFC', () => {
  it('has its own capability that starts at ask', () => expectPolicy('nfc', 'nfc.scan'));

  it('writes a text message as wire records', async () => {
    const p = page({ results: { 'nfc.write': {} } });
    const reader = new p.window.NDEFReader();
    await reader.write('hello');
    expect(p.calls.find((c) => c.method === 'nfc.write')!.args[0]).toEqual({ records: [{ recordType: 'text', data: 'aGVsbG8=', encoding: 'utf-8', lang: 'en' }], overwrite: true });
    await expect(reader.write({ records: [{ recordType: 'bogus', data: new Uint8Array(1) }] })).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('scans and fires reading events with NDEF records', async () => {
    const p = page();
    const reader = new p.window.NDEFReader();
    const seen: any[] = [];
    reader.onreading = (event: any) => seen.push(event);
    await reader.scan();
    await expect(reader.scan()).rejects.toMatchObject({ name: 'InvalidStateError' });
    p.emit('nfc.scan', { type: 'reading', serialNumber: '04:a1', records: [{ recordType: 'url', data: btoa('https://x.test/') }] });
    expect(seen).toHaveLength(1);
    expect(seen[0].serialNumber).toBe('04:a1');
    expect(seen[0].message.records[0].recordType).toBe('url');
    expect(new TextDecoder().decode(seen[0].message.records[0].data)).toBe('https://x.test/');
  });

  it('aborts a scan through its AbortSignal', async () => {
    const p = page();
    const controller = new AbortController();
    controller.abort();
    await expect(new p.window.NDEFReader().scan({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('host validates records', async () => {
    const { normalizeNdefRecords } = await import('../bridge/web-api/web-nfc');
    expect(() => normalizeNdefRecords([])).toThrow();
    expect(() => normalizeNdefRecords([{ recordType: 'nope', data: '' }])).toThrow();
    expect(normalizeNdefRecords([{ recordType: 'example.com:t', data: 'AA==' }])).toEqual([{ recordType: 'example.com:t', data: 'AA==' }]);
  });

  it('every slotControl action the bridge sends is in the broker allowlist (nfc.cancel reaches WebNfc)', () => {
    const broker = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/IsolatedBrowserBrokerService.java');
    const list = broker.match(/SLOT_CONTROL_ACTIONS = [^;]*?Arrays\.asList\(([\s\S]*?)\)\);/)?.[1] ?? '';
    const allowed = new Set(Array.from(list.matchAll(/"([^"]+)"/g), (m) => m[1]));
    expect(allowed.size).toBeGreaterThan(0);
    const used = new Set<string>();
    for (const file of readdirSync(new URL('../bridge/web-api/', import.meta.url))) {
      if (!file.endsWith('.ts')) continue;
      for (const m of read(`bridge/web-api/${file}`).matchAll(/slotControl\([^,]+,\s*'([^']+)'/g)) used.add(m[1]);
    }
    expect(used.has('nfc.cancel')).toBe(true);
    for (const action of used) expect([...allowed], action).toContain(action);
    expect([...allowed]).not.toContain('nfc.cancelWrite');
    expect(read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/WebNfc.java')).toContain('action.equals("nfc.cancel")');
  });
});

describe('11. Clipboard read', () => {
  it('has its own capability that starts at ask', () => expectPolicy('clipboardRead', 'clipboardRead.read'));

  it('falls back to the host only on NotAllowedError', async () => {
    const reject = (name: string) => () => Promise.reject(Object.assign(new Error('no'), { name }));
    const p = page({ results: { 'clipboardRead.read': { text: 'copied', html: '<b>copied</b>' } }, navigatorExtra: { clipboard: Object.create({ readText: reject('NotAllowedError'), read: reject('NotAllowedError') }) } });
    expect(await p.navigator.clipboard.readText()).toBe('copied');
    const items = await p.navigator.clipboard.read();
    expect(items[0].types).toEqual(['text/plain', 'text/html']);
    const other = page({ navigatorExtra: { clipboard: Object.create({ readText: reject('NotFoundError'), read: reject('NotFoundError') }) } });
    await expect(other.navigator.clipboard.readText()).rejects.toMatchObject({ name: 'NotFoundError' });
    expect(other.calls).toEqual([]);
  });
});

describe('12. Contact Picker', () => {
  it('has its own capability that starts at ask', () => expectPolicy('contactPicker', 'contacts.select'));

  it('rejects empty and unknown properties with TypeError', async () => {
    const p = page();
    expect(await p.navigator.contacts.getProperties()).toEqual(['name', 'email', 'tel', 'address']);
    await expect(p.navigator.contacts.select([])).rejects.toMatchObject({ name: 'TypeError' });
    await expect(p.navigator.contacts.select(['icon'])).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('host keeps only requested properties and at most one contact', async () => {
    const { normalizeContact } = await import('../bridge/web-api/contact-picker');
    expect(normalizeContact({ name: ['Ann'], email: ['a@x.test'], tel: ['1'] }, ['name', 'tel'])).toEqual({ name: ['Ann'], tel: ['1'] });
  });
});

describe('13. Badging', () => {
  it('has its own capability that starts at ask', () => expectPolicy('badging', 'badging.set'));

  it('maps arguments to set / clear and rejects bad numbers', async () => {
    const p = page({ results: { 'badging.set': {}, 'badging.clear': {} } });
    await p.navigator.setAppBadge();
    await p.navigator.setAppBadge(5);
    await p.navigator.setAppBadge(0);
    await p.navigator.clearAppBadge();
    await expect(p.navigator.setAppBadge(-1)).rejects.toMatchObject({ name: 'TypeError' });
    expect(p.calls.map((c) => [c.method, c.args[0]])).toEqual([['badging.set', { flag: true }], ['badging.set', { contents: 5 }], ['badging.clear', undefined], ['badging.clear', undefined]]);
  });

  it('host validates the badge value', async () => {
    const { normalizeBadge } = await import('../bridge/web-api/badging');
    expect(normalizeBadge(undefined)).toBe('flag');
    expect(normalizeBadge(0)).toBe(null);
    expect(normalizeBadge(7)).toBe(7);
    expect(() => normalizeBadge(1.5)).toThrow();
    expect(() => normalizeBadge(-2)).toThrow();
  });
});

describe('14. BarcodeDetector', () => {
  it('has its own capability that starts at ask', () => expectPolicy('barcodeDetector', 'barcodeDetector.detect'));

  it('validates formats and lists the supported ones', async () => {
    const p = page();
    expect(() => new p.window.BarcodeDetector({ formats: [] })).toThrow(/empty/);
    expect(() => new p.window.BarcodeDetector({ formats: ['qr'] })).toThrow(/BarcodeFormat/);
    expect(await p.window.BarcodeDetector.getSupportedFormats()).toContain('qr_code');
    await expect(new p.window.BarcodeDetector().detect(null)).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('host keeps known formats and finite geometry', async () => {
    const { normalizeBarcodes } = await import('../bridge/web-api/barcode-detector');
    expect(normalizeBarcodes({ barcodes: [{ rawValue: 'x', format: 'qr_code', boundingBox: { x: 1, y: 2, width: 3, height: NaN }, cornerPoints: [{ x: 1, y: 1 }] }, { rawValue: 'y', format: 'weird' }] }))
      .toEqual([{ rawValue: 'x', format: 'qr_code', boundingBox: { x: 1, y: 2, width: 3, height: 0 }, cornerPoints: [{ x: 1, y: 1 }] }]);
  });
});

describe('16. Share Target', () => {
  it('has its own capability that starts at ask; the host chooser is the prompt (no entry call)', () => {
    const item = policyItem('shareTarget');
    expect(item.methods['shareTarget.files']?.kind).toBe('handle');
    expect(Object.values(item.methods).some((method) => method.kind === 'entry')).toBe(false);
    expect(APP_BROWSER_CAPABILITIES).toContain('shareTarget' as any);
    expect(MINI_APP_PROMPT_BY_DEFAULT_CAPABILITIES).toContain('shareTarget');
    expect(read('app.config.schema.json')).toContain('"shareTarget"');
  });

  it('parses the manifest share_target against the package', async () => {
    const { parseManifestShareTarget } = await import('../bridge/web-api/share-target');
    const files = new Set(['index.html', 'share.html']);
    const parse = (raw: unknown) => parseManifestShareTarget(raw, (p) => p, (p) => files.has(p));
    expect(parse(undefined)).toBeUndefined();
    expect(parse({ action: '/share.html?x=1', method: 'GET', params: { title: 't', text: 'body', url: 'link' } }))
      .toEqual({ action: 'share.html', params: { title: 't', text: 'body', url: 'link' } });
    expect(parse({ action: 'share.html', params: { files: { name: 'f', accept: 'image/*' } } })?.files).toEqual([{ name: 'f', accept: ['image/*'] }]);
    expect(() => parse({ action: 'missing.html', params: { text: 't' } })).toThrow();
    expect(() => parse({ action: 'share.html', params: {} })).toThrow();
    expect(() => parse({ action: 'share.html', params: { text: 'a b' } })).toThrow();
    expect(() => parse({ action: 'share.html', method: 'PUT', params: { text: 't' } })).toThrow();
  });

  it('builds the GET query from the manifest names and matches files by accept', async () => {
    const { shareTargetQuery, shareTargetAccepts } = await import('../bridge/web-api/share-target');
    const target = { action: 'share.html', params: { title: 'subject', text: 'body' }, files: [{ name: 'f', accept: ['image/*', '.pdf'] }] };
    expect(shareTargetQuery(target, { title: 'Hi', text: 'see', url: 'https://x.test/a' })).toBe('?subject=Hi&body=see+https%3A%2F%2Fx.test%2Fa');
    expect(shareTargetQuery({ action: 'a.html', params: {} }, { text: 'x' })).toBe('');
    const share = (files: any[]) => ({ shareId: 'share-1234', files });
    expect(shareTargetAccepts(target, share([{ name: 'a.png', type: 'image/png', size: 1 }]))).toBe(true);
    expect(shareTargetAccepts(target, share([{ name: 'doc.PDF', type: 'application/octet-stream', size: 1 }]))).toBe(true);
    expect(shareTargetAccepts(target, share([{ name: 'a.txt', type: 'text/plain', size: 1 }]))).toBe(false);
    expect(shareTargetAccepts({ action: 'a.html', params: { text: 't' } }, share([{ name: 'a.png', type: 'image/png', size: 1 }]))).toBe(false);
  });

  it('exposes NativeKit.shareTarget.files() once and reassembles chunked files', async () => {
    const p = page({ results: {
      'shareTarget.files': { files: [{ index: 0, name: 'a.txt', type: 'text/plain', size: 5 }] },
      'shareTarget.read': (options: any) => options.offset === 0 ? { data: btoa('hel'), eof: false } : { data: btoa('lo'), eof: true },
    } });
    const files = await p.window.NativeKit.shareTarget.files();
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('a.txt');
    expect(await files[0].text()).toBe('hello');
    expect(await p.window.NativeKit.shareTarget.files()).toEqual([]);
    expect(p.calls.filter((c) => c.method === 'shareTarget.files')).toHaveLength(1);
  });

  it('declares the exported share activity in the host process', () => {
    const manifest = read('plugins/isolated-browser/android/src/main/AndroidManifest.xml');
    const entry = manifest.match(/<activity\s+android:name="dev\.nativekit\.isolatedbrowser\.MiniAppShareTargetActivity"[\s\S]*?<\/activity>/)?.[0];
    expect(entry).toBeTruthy();
    expect(entry).not.toContain('android:process');
    expect(entry).toContain('android.intent.action.SEND');
    expect(entry).toContain('android.intent.action.SEND_MULTIPLE');
    const java = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/WebShareTarget.java');
    expect(java).toContain('MAX_FILES = 10');
    expect(java).toContain('MAX_TOTAL_BYTES = 16L * 1024 * 1024');
  });

  it('never reads the host app own provider (files/, cache/) for a share', () => {
    const java = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/WebShareTarget.java');
    expect(java).toContain('if (!fromOtherApp(context, uri)) continue;');
    expect(java).toContain('resolveContentProvider(authority, 0)');
    expect(java).toContain('return provider != null && provider.packageName != null && !own.equals(provider.packageName);');
    expect(java.indexOf('if (!fromOtherApp(context, uri)) continue;')).toBeLessThan(java.indexOf('resolver.openInputStream(uri)'));
  });
});

describe('17. Web Bluetooth', () => {
  it('has its own capability that starts at ask', () => expectPolicy('bluetooth', 'bluetooth.requestDevice'));

  it('host validates requestDevice options, resolves names and applies the blocklist', async () => {
    const { normalizeRequestDeviceOptions, resolveBluetoothUuid } = await import('../bridge/web-api/bluetooth');
    expect(resolveBluetoothUuid('heart_rate')).toBe('0000180d-0000-1000-8000-00805f9b34fb');
    expect(resolveBluetoothUuid(0x180f)).toBe('0000180f-0000-1000-8000-00805f9b34fb');
    expect(() => resolveBluetoothUuid('HEART')).toThrow();
    expect(() => normalizeRequestDeviceOptions({})).toThrow(/filters/);
    expect(() => normalizeRequestDeviceOptions({ filters: [] })).toThrow();
    expect(() => normalizeRequestDeviceOptions({ filters: [{}] })).toThrow();
    expect(() => normalizeRequestDeviceOptions({ acceptAllDevices: true, filters: [{ name: 'x' }] })).toThrow();
    expect(() => normalizeRequestDeviceOptions({ filters: [{ services: ['human_interface_device'] }] })).toThrow(/blocklisted/);
    const normalized = normalizeRequestDeviceOptions({ filters: [{ services: ['heart_rate'] }, { namePrefix: 'Dev' }], optionalServices: ['battery_service', 0x1812] });
    expect(normalized.filters).toEqual([{ services: ['0000180d-0000-1000-8000-00805f9b34fb'] }, { namePrefix: 'Dev' }]);
    expect(normalized.allowed.sort()).toEqual(['0000180d-0000-1000-8000-00805f9b34fb', '0000180f-0000-1000-8000-00805f9b34fb']);
    expect(normalizeRequestDeviceOptions({ acceptAllDevices: true }).allowed).toEqual([]);
  });

  it('blocklist matches the WebBluetoothCG gatt_blocklist.txt registry', async () => {
    const { BLUETOOTH_BLOCKLIST, blocklisted } = await import('../bridge/web-api/bluetooth');
    // Copy of https://raw.githubusercontent.com/WebBluetoothCG/registries/master/gatt_blocklist.txt
    const registry = `
00001812-0000-1000-8000-00805f9b34fb
00001530-1212-efde-1523-785feabcd123
f000ffc0-0451-4000-b000-000000000000
00060000-0000-1000-8000-00805f9b34fb
0000fffd-0000-1000-8000-00805f9b34fb
0000fff9-0000-1000-8000-00805f9b34fb
0000fde2-0000-1000-8000-00805f9b34fb
00002a02-0000-1000-8000-00805f9b34fb exclude-writes
00002a03-0000-1000-8000-00805f9b34fb
00002a25-0000-1000-8000-00805f9b34fb
00002902-0000-1000-8000-00805f9b34fb exclude-writes
00002903-0000-1000-8000-00805f9b34fb exclude-writes`;
    const expected: Record<string, string> = {};
    for (const line of registry.trim().split('\n')) {
      const [uuid, kind] = line.trim().split(/\s+/);
      expected[uuid] = kind ?? 'exclude';
    }
    expect({ ...BLUETOOTH_BLOCKLIST }).toEqual(expected);
    expect(blocklisted('0000fde2-0000-1000-8000-00805f9b34fb')).toBe(true);
    expect(blocklisted('00002902-0000-1000-8000-00805f9b34fb', 'reads')).toBe(false);
    expect(blocklisted('00002902-0000-1000-8000-00805f9b34fb', 'writes')).toBe(true);
  });

  it('shim requires user activation and maps a cancelled chooser to NotFoundError', async () => {
    const inactive = page({ active: false });
    await expect(inactive.navigator.bluetooth.requestDevice({ acceptAllDevices: true })).rejects.toMatchObject({ name: 'NotAllowedError' });
    const p = page({ results: { 'bluetooth.requestDevice': Object.assign(new Error('User cancelled'), { code: 'NOT_FOUND' }) } });
    await expect(p.navigator.bluetooth.requestDevice({ acceptAllDevices: true })).rejects.toMatchObject({ name: 'NotFoundError' });
    expect(p.window.BluetoothUUID.getService('battery_service')).toBe('0000180f-0000-1000-8000-00805f9b34fb');
  });

  it('connects, reads and gets notifications through the device handle', async () => {
    const p = page({ results: {
      'bluetooth.requestDevice': { handle: 'h1', id: 'h1', name: 'Band' },
      'bluetooth.connect': { connected: true },
      'bluetooth.getPrimaryServices': { services: [{ uuid: '0000180f-0000-1000-8000-00805f9b34fb', id: '0000180f-0000-1000-8000-00805f9b34fb#1' }] },
      'bluetooth.getCharacteristics': { characteristics: [{ uuid: '00002a19-0000-1000-8000-00805f9b34fb', id: '0000180f-0000-1000-8000-00805f9b34fb#1/00002a19-0000-1000-8000-00805f9b34fb#2', properties: { read: true, notify: true } }] },
      'bluetooth.readValue': { value: btoa(String.fromCharCode(87)) },
      'bluetooth.startNotifications': {},
    } });
    const device = await p.navigator.bluetooth.requestDevice({ filters: [{ services: ['battery_service'] }] });
    expect(device.name).toBe('Band');
    await expect(device.gatt.getPrimaryService('battery_service')).rejects.toMatchObject({ name: 'NetworkError' });
    await device.gatt.connect();
    expect(device.gatt.connected).toBe(true);
    const service = await device.gatt.getPrimaryService('battery_service');
    const characteristic = await service.getCharacteristic('battery_level');
    expect((await characteristic.readValue()).getUint8(0)).toBe(87);
    await characteristic.startNotifications();
    const seen: number[] = [];
    characteristic.addEventListener('characteristicvaluechanged', () => seen.push(characteristic.value.getUint8(0)));
    p.emit('bluetooth.events', { type: 'valuechanged', characteristic: '0000180f-0000-1000-8000-00805f9b34fb#1/00002a19-0000-1000-8000-00805f9b34fb#2', value: btoa(String.fromCharCode(42)) });
    expect(seen).toEqual([42]);
    let disconnected = 0;
    device.addEventListener('gattserverdisconnected', () => { disconnected += 1; });
    p.emit('bluetooth.events', { type: 'disconnected' });
    expect(device.gatt.connected).toBe(false);
    expect(disconnected).toBe(1);
    expect(await p.navigator.bluetooth.getDevices()).toHaveLength(1);
  });
});

describe('19. USB serial (NativeKit.serial)', () => {
  it('has its own capability that starts at ask', () => expectPolicy('serial', 'serial.requestPort'));

  it('host validates filters and SerialOptions', async () => {
    const { normalizeSerialFilters, normalizeSerialOptions } = await import('../bridge/web-api/serial');
    expect(normalizeSerialFilters({ filters: [{ usbVendorId: 0x2341, usbProductId: 0x43 }] })).toEqual([{ usbVendorId: 0x2341, usbProductId: 0x43 }]);
    expect(() => normalizeSerialFilters({ filters: [{ usbProductId: 1 }] })).toThrow();
    expect(() => normalizeSerialFilters({ filters: [{}] })).toThrow();
    expect(normalizeSerialOptions({ baudRate: 9600 })).toEqual({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', bufferSize: 255, flowControl: 'none' });
    expect(() => normalizeSerialOptions({})).toThrow();
    expect(() => normalizeSerialOptions({ baudRate: 9600, dataBits: 6 })).toThrow();
    expect(() => normalizeSerialOptions({ baudRate: 9600, parity: 'mark' })).toThrow();
    expect(() => normalizeSerialOptions({ baudRate: 9600, flowControl: 'hardware' })).toThrow();
  });

  it('does not define navigator.serial and needs user activation', async () => {
    const inactive = page({ active: false });
    expect(inactive.navigator.serial).toBeUndefined();
    await expect(inactive.window.NativeKit.serial.requestPort()).rejects.toMatchObject({ name: 'NotAllowedError' });
    const p = page({ results: { 'serial.requestPort': Object.assign(new Error('none'), { code: 'NOT_FOUND' }) } });
    await expect(p.window.NativeKit.serial.requestPort()).rejects.toMatchObject({ name: 'NotFoundError' });
  });

  it('opens once, writes, and reports InvalidStateError for double open and closed ports', async () => {
    const p = page({ results: {
      'serial.requestPort': { handle: 's1', usbVendorId: 0x2341, usbProductId: 0x43 },
      'serial.open': {}, 'serial.close': {}, 'serial.setSignals': {},
      'serial.getPorts': { ports: [{ handle: 's1', usbVendorId: 0x2341, usbProductId: 0x43 }] },
    } });
    const port = await p.window.NativeKit.serial.requestPort({ filters: [{ usbVendorId: 0x2341 }] });
    expect(port.getInfo()).toEqual({ usbVendorId: 0x2341, usbProductId: 0x43 });
    expect((await p.window.NativeKit.serial.getPorts())[0]).toBe(port);
    await expect(port.setSignals({ dataTerminalReady: true })).rejects.toMatchObject({ name: 'InvalidStateError' });
    await port.open({ baudRate: 115200 });
    await expect(port.open({ baudRate: 115200 })).rejects.toMatchObject({ name: 'InvalidStateError' });
    await port.setSignals({ dataTerminalReady: false });
    await port.close();
    await expect(port.close()).rejects.toMatchObject({ name: 'InvalidStateError' });
    expect(p.calls.find((c) => c.method === 'serial.open')?.args[0]).toEqual({ handle: 's1', options: { baudRate: 115200 } });
  });
});
