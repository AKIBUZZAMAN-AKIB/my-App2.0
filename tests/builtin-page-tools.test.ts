// Built-in page agent tools (bridge/builtin-page-tools.ts): main app pages offer tools to the
// agent without being App Browser mini apps. Checks the registry, the confinement of each page
// to its own data, the ProFit store format and the take-in of the old mini-app copy, Calendar
// and Academic over localStorage, live refresh, hidden tools, the permission steps, and the
// precedence over a mini app with the same appId.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PAGE_PROVIDERS, BUILTIN_STAMP_PREFIX, confinedFs, confinedLocalStorage, createBuiltinPageTools, withBuiltinPages,
  type BuiltinChannelMessage, type BuiltinPageProvider, type BuiltinTransport,
} from '../bridge/builtin-page-tools';
import {
  createAgentToolBroker, createLocalJsonStore, parseAgentManifest, registerAgentTools, shardedStoreApi,
  type AgentToolBrokerDeps, type InstalledAgentApp, type PermissionAsk, type PermissionChoice,
} from '../bridge/mini-app-agent-tools';
import { memoryFs } from './helpers/memory-fs';

const PROFIT = 'com.akib.profit';
const CALENDAR = 'com.akib.calendar';
const ACADEMIC = 'com.akib.academic';
const MINI_DIR = 'nativekit-app-browser/com.akib.profit/profit/store';

const profitDoc = () => ({
  groups: [{ id: 'g1', name: 'General', color: '#000' }],
  habits: [{ id: 'h1', groupId: 'g1', name: 'Run', type: 'check', target: '1', minTarget: '0' }],
  logs: { 'h1_2026-11-30': { val: '1', note: '', ts: 1 }, 'h1_2026-10-02': { val: '1', note: '', ts: 2 } },
});

function memoryLocalStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    storage: { getItem: (key: string) => map.has(key) ? map.get(key)! : null, setItem: (key: string, value: string) => { map.set(key, String(value)); } },
  };
}

function fakeTransport() {
  const posted: BuiltinChannelMessage[] = [];
  const listeners = new Set<(message: BuiltinChannelMessage) => void>();
  const transport: BuiltinTransport = {
    post: (message) => { posted.push(message); },
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const emit = (message: BuiltinChannelMessage) => { for (const listener of Array.from(listeners)) listener(message); };
  return { transport, posted, emit, listeners };
}

const miniDeps = (overrides: Partial<AgentToolBrokerDeps> = {}): AgentToolBrokerDeps => ({
  listApps: async () => [],
  listSkipped: async () => [],
  sandboxFs: () => { throw new Error('no mini app fs in this test'); },
  ask: async () => 'deny',
  kv: { get: async () => undefined, set: async () => {} },
  hostSend: async () => ({ queued: false }),
  hostRequest: async () => { throw new Error('no mini app'); },
  resolveTarget: () => undefined,
  launchHidden: async () => { throw new Error('no mini app'); },
  ...overrides,
});

function setup(options: { choice?: PermissionChoice; local?: Record<string, string>; mini?: Partial<AgentToolBrokerDeps>; providers?: BuiltinPageProvider[]; openHiddenFrame?: (url: string) => { close: () => void }; nativeKit?: any } = {}) {
  let clock = Date.UTC(2026, 11, 1, 12);
  let ids = 0;
  const mem = memoryFs({ now: () => clock });
  const local = memoryLocalStorage(options.local);
  const channel = fakeTransport();
  const asks: PermissionAsk[] = [];
  const kvData = new Map<string, unknown>();
  const builtin = createBuiltinPageTools({
    dataFs: mem.fs,
    localStorage: local.storage,
    transport: channel.transport,
    openHiddenFrame: options.openHiddenFrame,
    providers: options.providers,
    now: () => clock,
    randomId: () => `r${++ids}`,
    readyTimeoutMs: 200,
    nativeKit: options.nativeKit ? () => options.nativeKit : undefined,
  });
  const deps = withBuiltinPages(miniDeps({
    ask: async (ask) => { asks.push(ask); return options.choice ?? 'allow_once'; },
    kv: { get: async (key) => kvData.get(key), set: async (key, value) => { kvData.set(key, JSON.parse(JSON.stringify(value))); } },
    ...options.mini,
  }), builtin);
  const broker = createAgentToolBroker({ ...deps, now: () => clock, randomId: () => `id${++ids}` });
  const profitStore = (dir = 'profit/store') => shardedStoreApi().createStore({ fs: mem.fs, dir, shardBy: { logs: 'month' }, now: () => clock });
  return { broker, builtin, deps, mem, local, channel, asks, profitStore, tick: (ms: number) => { clock += ms; }, now: () => clock };
}

describe('built-in page registry', () => {
  it('ProFit, Calendar and Academic parse, and every tool is documented in its SKILL.md', () => {
    expect(BUILTIN_PAGE_PROVIDERS.map((p) => [p.appId, p.page])).toEqual([[PROFIT, 'profit.html'], [CALENDAR, 'calendar.html'], [ACADEMIC, 'academic.html']]);
    for (const provider of BUILTIN_PAGE_PROVIDERS) {
      const manifest = parseAgentManifest(JSON.stringify(provider.manifest), provider.appId, provider.skill, undefined, { builtin: true });
      for (const tool of manifest.tools) expect(provider.skill).toContain(`\`${tool.name}\``);
      const prefix = manifest.tools[0].name.split('.')[0];
      const mentioned = [...provider.skill.matchAll(new RegExp('`(' + prefix + '\\.[A-Za-z]+)`', 'g'))].map((m) => m[1]);
      for (const name of mentioned.filter((n) => !n.endsWith('.html'))) expect(manifest.tools.map((tool) => tool.name)).toContain(name);
    }
  });

  it('the three copies of profit-storage.js are the same file', () => {
    const page = readFileSync('www/profit-storage.js', 'utf8');
    expect(readFileSync('bridge/profit-storage.js', 'utf8')).toBe(page);
    expect(readFileSync('examples/profit-mini-app/profit-storage.js', 'utf8')).toBe(page);
  });

  it('each page loads the channel with its own app id', () => {
    for (const provider of BUILTIN_PAGE_PROVIDERS) {
      const html = readFileSync(`www/${provider.page}`, 'utf8');
      expect(html).toContain(`<script src="builtin-agent-channel.js" data-app-id="${provider.appId}"></script>`);
    }
  });

  it('the ProFit built-in tools match the ProFit mini app ones (same names, inputs, operations)', () => {
    const builtin = JSON.parse(readFileSync('bridge/builtin-pages/profit/nativekit.agent.json', 'utf8'));
    const mini = JSON.parse(readFileSync('examples/profit-mini-app/nativekit.agent.json', 'utf8'));
    expect(builtin).toEqual(mini);
  });

  it('the Calendar page is built as separate minified files and uses the native store', () => {
    const html = readFileSync('www/calendar.html', 'utf8');
    expect(html).not.toMatch(/\n\s/);
    const entry = /<script type="module" async src="(calendar-app\/main-[A-Z0-9]+\.js)"><\/script>/.exec(html);
    expect(entry).not.toBeNull();
    expect(html).toMatch(/<link rel="stylesheet" href="calendar-app\/calendar-[A-Z0-9]+\.css">/);
    const chunks = readdirSync('www/calendar-app').filter((file) => file.endsWith('.js'));
    expect(chunks.length).toBeGreaterThan(5);
    const all = chunks.map((file) => readFileSync(`www/calendar-app/${file}`, 'utf8'));
    expect(all.join('\n')).toContain('calendar/store');
    expect(all.join('\n')).not.toContain('"calendar-events",JSON.stringify');
    expect(readFileSync(`www/${entry![1]}`, 'utf8')).not.toContain('calendar/store');
    const academic = readFileSync('www/academic.html', 'utf8');
    expect(academic).toContain("'vuhub.prefs.v1'");
    expect(academic).toMatch(/rows: \[\{ id: 'r1', code: '', credits: 3, grade: 'A' \}\]/);
  });

  it('"local-storage-json" is only for built-in pages', () => {
    const manifest = JSON.stringify(BUILTIN_PAGE_PROVIDERS[2].manifest);
    expect(() => parseAgentManifest(manifest, ACADEMIC, '')).toThrow(/only available to built-in pages/);
    expect(parseAgentManifest(manifest, ACADEMIC, '', undefined, { builtin: true }).storage['academic.prefs']).toMatchObject({ backend: 'local-storage-json', key: 'vuhub.prefs.v1' });
  });

  it('a provider whose storage leaves its declared data is skipped with the reason', async () => {
    const bad: BuiltinPageProvider = { ...BUILTIN_PAGE_PROVIDERS[2], localKeys: ['other-key'] };
    const t = setup({ providers: [bad] });
    const tools = await t.broker.listTools();
    expect(tools).toEqual([]);
    const why = await t.broker.explainEmpty();
    expect(why).toMatchObject({ installedApps: 0, builtinPages: 1 });
    expect(why.skipped).toEqual([{ appId: ACADEMIC, name: 'Academic (VU Hub)', source: 'builtin', reason: expect.stringMatching(/vuhub\.prefs\.v1 is not in the provider's localKeys/) }]);
    expect(why.hint).toMatch(/built-in pages could not offer their tools/);
  });

  it('a turned-off provider is explained', async () => {
    const t = setup();
    const builtin = createBuiltinPageTools({ dataFs: t.mem.fs, localStorage: t.local.storage, disabled: () => [PROFIT, CALENDAR, ACADEMIC] });
    const broker = createAgentToolBroker(withBuiltinPages(miniDeps(), builtin));
    expect(await broker.listTools()).toEqual([]);
    const why = await broker.explainEmpty();
    expect(why.builtinPages).toBe(3);
    expect(why.skipped.map((entry) => entry.reason)).toEqual(Array(3).fill('the built-in page provider is turned off'));
  });
});

describe('confinement', () => {
  it('a page reaches only its own data roots', async () => {
    const mem = memoryFs();
    const fs = confinedFs(mem.fs, ['profit/store'], 'ProFit');
    await fs.write('profit/store/head.json', '{}');
    expect(await fs.read('profit/store/head.json')).toBe('{}');
    for (const path of ['../secret', 'profit/store/../../x', 'profit/storex/a', '/profit/store/a', 'other/a', 'profit', 'profit/store//a', 'nativekit-app-browser/com.akib.profit/profit/store/head.json']) {
      expect(() => fs.read(path)).toThrow(/not allowed|outside the page's data/);
    }
  });

  it('a page reaches only its own localStorage keys', () => {
    const local = memoryLocalStorage({ 'calendar-events': '{}', secret: 'x' });
    const storage = confinedLocalStorage(local.storage, ['calendar-events'], 'Calendar');
    expect(storage.getItem('calendar-events')).toBe('{}');
    expect(() => storage.getItem('secret')).toThrow(/not the page's/);
    expect(() => storage.setItem('vuhub.prefs.v1', '{}')).toThrow(/not the page's/);
  });

  it('the broker hands a built-in page only its own data', () => {
    const t = setup();
    expect(() => t.deps.sandboxFs(CALENDAR).read('profit/store/head.json')).toThrow(/outside the page's data/);
    expect(() => t.deps.localJson!(PROFIT).getItem('calendar-events')).toThrow(/not the page's/);
    expect(() => t.deps.localJson!(ACADEMIC).getItem('calendar-events')).toThrow(/not the page's/);
  });
});

describe('ProFit as a built-in page', () => {
  it('reads and writes profit/store in the page\'s sharded format, refreshes the page, and can be undone', async () => {
    const t = setup();
    await t.profitStore().commit(profitDoc());
    const read = await t.broker.call(PROFIT, 'profit.read', { from: '2026-11-01', to: '2026-11-30' });
    expect(read).toMatchObject({ ok: true, result: { logs: { 'h1_2026-11-30': { val: '1', note: '', ts: 1 } } } });
    expect(t.asks[0]).toMatchObject({ appId: PROFIT, access: 'read' });

    const write = await t.broker.call(PROFIT, 'profit.logHabit', { habitId: 'h1', date: '2026-12-01', value: '1', note: 'morning' });
    expect(write.ok).toBe(true);
    expect(t.asks[1]).toMatchObject({ appId: PROFIT, tool: 'profit.logHabit', access: 'write' });
    const stored = await t.profitStore().load();
    expect(stored.data!.logs['h1_2026-12-01']).toEqual({ val: '1', note: 'morning', ts: t.now() });
    // The page's own files: the sharded store keeps logs by month.
    expect([...t.mem.files.keys()].some((path) => path.startsWith('profit/store/') && /2026-12/.test(path))).toBe(true);
    expect([...t.mem.files.keys()].some((path) => path.startsWith('nativekit-app-browser/'))).toBe(false);

    // Live refresh: the open page gets the notify topic, a page shown later sees the stamp.
    expect(t.channel.posted.at(-1)).toMatchObject({ type: 'notify', appId: PROFIT, topic: 'profit.refresh', payload: { tool: 'profit.logHabit' } });
    expect(JSON.parse(t.local.map.get(BUILTIN_STAMP_PREFIX + PROFIT)!)).toEqual({ topic: 'profit.refresh', stamp: t.now() });

    const undone = await t.broker.undo((write as any).undoId);
    expect(undone.ok).toBe(true);
    expect((await t.profitStore().load()).data).toEqual(profitDoc());
  });

  it('refuses writes with STORAGE_EMPTY until the page has saved data', async () => {
    const t = setup();
    const result = await t.broker.call(PROFIT, 'profit.logHabit', { habitId: 'h1', date: '2026-12-01', value: '1' });
    expect(result).toMatchObject({ ok: false, code: 'STORAGE_EMPTY' });
    expect(t.mem.files.size).toBe(0);
  });

  it('a denied write changes nothing and does not refresh the page', async () => {
    const t = setup({ choice: 'deny' });
    await t.profitStore().commit(profitDoc());
    const result = await t.broker.call(PROFIT, 'profit.logHabit', { habitId: 'h1', date: '2026-12-01', value: '1' });
    expect(result).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
    expect((await t.profitStore().load()).data).toEqual(profitDoc());
    expect(t.channel.posted).toEqual([]);
  });

  it('takes in the data saved while ProFit ran as a mini app, once, so nothing is split', async () => {
    const t = setup();
    await t.profitStore(MINI_DIR).commit(profitDoc());
    const read = await t.broker.call(PROFIT, 'profit.read', {});
    expect(read).toMatchObject({ ok: true, result: profitDoc() });
    expect((await t.profitStore().load()).data).toEqual(profitDoc());
    const marker = JSON.parse(t.mem.files.get('profit/store/miniapp-import.json')!.text);
    expect(marker).toMatchObject({ from: MINI_DIR, mode: 'copied' });

    // The mini-app copy is never changed, and an unchanged copy is not taken in again.
    const miniBefore = JSON.stringify([...t.mem.files.entries()].filter(([path]) => path.startsWith(MINI_DIR)));
    await t.broker.call(PROFIT, 'profit.removeLog', { habitId: 'h1', date: '2026-11-30' });
    expect((await t.profitStore().load()).data!.logs['h1_2026-11-30']).toBeUndefined();
    await t.broker.call(PROFIT, 'profit.read', {});
    expect((await t.profitStore().load()).data!.logs['h1_2026-11-30']).toBeUndefined();
    expect(JSON.stringify([...t.mem.files.entries()].filter(([path]) => path.startsWith(MINI_DIR)))).toBe(miniBefore);
  });

  it('merges both copies when both have data: by id for habits and groups, newer ts for logs', async () => {
    const t = setup();
    const own = profitDoc();
    own.habits.push({ id: 'h2', groupId: 'g1', name: 'Read', type: 'check', target: '1', minTarget: '0' });
    (own.logs as any)['h1_2026-11-29'] = { val: '0', note: 'old', ts: 5 };
    await t.profitStore().commit(own);
    const mini = profitDoc();
    mini.habits.push({ id: 'h3', groupId: 'g1', name: 'Swim', type: 'check', target: '1', minTarget: '0' });
    (mini.logs as any)['h1_2026-11-29'] = { val: '1', note: 'new', ts: 9 };
    (mini.logs as any)['h3_2026-11-29'] = { val: '1', note: '', ts: 9 };
    await t.profitStore(MINI_DIR).commit(mini);

    const read = await t.broker.call(PROFIT, 'profit.read', {});
    const data = (read as any).result;
    expect(data.habits.map((h: any) => h.id)).toEqual(['h1', 'h2', 'h3']);
    expect(data.logs['h1_2026-11-29']).toEqual({ val: '1', note: 'new', ts: 9 });
    expect(data.logs['h3_2026-11-29']).toBeDefined();
    expect(data.logs['h1_2026-10-02']).toBeDefined();
    expect(JSON.parse(t.mem.files.get('profit/store/miniapp-import.json')!.text).mode).toBe('merged');
  });

  it('profit.analytics runs in a hidden copy of the page with the stored data handed over', async () => {
    const frames: string[] = [];
    const close = vi.fn();
    let t!: ReturnType<typeof setup>;
    t = setup({
      openHiddenFrame: (url) => {
        frames.push(url);
        const session = new URL(url, 'https://localhost/').searchParams.get('nkAgentSession')!;
        queueMicrotask(() => t.channel.emit({ v: 1, type: 'ready', appId: PROFIT, session }));
        const unsubscribe = t.channel.transport.subscribe(() => {});
        unsubscribe();
        return { close };
      },
    });
    await t.profitStore().commit(profitDoc());
    // The hidden page answers each request it gets with a summary of the data it was handed.
    const origPost = t.channel.transport.post;
    t.channel.transport.post = (message) => {
      origPost(message);
      if (message.type === 'request') {
        const payload = message.payload as any;
        queueMicrotask(() => t.channel.emit({ v: 1, type: 'reply', appId: PROFIT, session: message.session, id: message.id, ok: true, payload: { habits: payload.data.habits.length, input: payload.input } }));
      }
    };
    const result = await t.broker.call(PROFIT, 'profit.analytics', { timeframe: 'W' });
    expect(result).toMatchObject({ ok: true, result: { habits: 1, input: { timeframe: 'W' } } });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatch(/^\.\/profit\.html\?nkAgentHidden=1&nkAgentSession=builtin%3Acom\.akib\.profit%3A/);
    expect(close).toHaveBeenCalled();
    const request = t.channel.posted.find((message) => message.type === 'request') as any;
    expect(request.topic).toBe('agent.tool.profit.analytics');
    expect(request.payload.data).toEqual(profitDoc());
  });

  it('a hidden page that never starts is reported, not hung', async () => {
    const close = vi.fn();
    const t = setup({ openHiddenFrame: () => ({ close }) });
    await t.profitStore().commit(profitDoc());
    const result = await t.broker.call(PROFIT, 'profit.analytics', {});
    expect(result.ok).toBe(false);
    expect((result as any).error).toMatch(/did not start in time/);
    expect(close).toHaveBeenCalled();
  });
});

describe('Calendar as a built-in page (native storage)', () => {
  // what an older build of the page left in localStorage
  const legacy = () => ({
    'calendar-events': JSON.stringify({ version: 1, events: [
      { id: 1, title: 'Demo', description: '', startDate: '2026-11-30T03:00:00.000Z', endDate: '2026-11-30T04:00:00.000Z', color: 'blue', subject: { id: 'subject-none', name: 'No subject' }, sample: true },
      { id: 1764590000000, title: 'Exam', description: 'Room 4', startDate: '2026-12-03T04:00:00.000Z', endDate: '2026-12-05T06:00:00.000Z', color: 'red', subject: { id: 'subject-study', name: 'Study' } },
    ] }),
    'calendar-subjects': JSON.stringify({ version: 2, subjects: [{ id: 'subject-study', name: 'Study' }, { id: 'custom-x', name: 'Gym', custom: true }] }),
    'calendar-settings': JSON.stringify({ view: 'week', use24HourFormat: false }),
  });
  const calStore = (t: ReturnType<typeof setup>) => shardedStoreApi().createStore({ fs: t.mem.fs, dir: 'calendar/store', shardBy: {}, now: t.now });
  const stored = async (t: ReturnType<typeof setup>) => (await calStore(t).load()).data as any;

  function fakeNativeKit(now: () => number) {
    const pending: any[] = [];
    const alarms: any[] = [];
    const nk = {
      notifications: {
        check: vi.fn(async () => ({ display: 'granted' })),
        request: vi.fn(async () => ({ display: 'granted' })),
        pending: vi.fn(async () => ({ notifications: pending.map((n) => ({ ...n })) })),
        schedule: vi.fn(async (list: any[]) => { for (const n of list) { const i = pending.findIndex((p) => p.id === n.id); if (i >= 0) pending.splice(i, 1); pending.push(n); } }),
        cancel: vi.fn(async (ids: number[]) => { for (const id of ids) { const i = pending.findIndex((p) => p.id === id); if (i >= 0) pending.splice(i, 1); } }),
      },
      alarms: {
        capabilities: vi.fn(async () => ({ exact: true })),
        list: vi.fn(async () => ({ alarms: alarms.map((a) => ({ ...a })) })),
        schedule: vi.fn(async (a: any) => { const i = alarms.findIndex((x) => x.id === a.id); if (i >= 0) alarms.splice(i, 1); alarms.push({ ...a, scheduledAt: a.at }); }),
        cancel: vi.fn(async (id: string) => { const i = alarms.findIndex((x) => x.id === id); if (i >= 0) alarms.splice(i, 1); }),
      },
    };
    return { nk, pending, alarms, now };
  }

  it('moves the old localStorage data into native storage before the first call, and keeps the old copy', async () => {
    const t = setup({ local: legacy() });
    const all: any = await t.broker.call(CALENDAR, 'calendar.read', {});
    expect(all.ok).toBe(true);
    expect(all.result.events.map((e: any) => [e.id, e.title, e.subjectId])).toEqual([['evt-1', 'Demo', 'subject-none'], ['evt-1764590000000', 'Exam', 'subject-study']]);
    expect(all.result.events[1]).toMatchObject({ description: 'Room 4', color: 'red', reminder: 'off' });
    expect(all.result.subjects).toEqual([{ id: 'subject-study', name: 'Study' }, { id: 'custom-x', name: 'Gym', custom: true }]);
    const doc = await stored(t);
    expect(doc.version).toBe(3);
    expect(doc.settings).toEqual({ view: 'week', use24HourFormat: false });
    expect(t.local.map.get('calendar-events')).toBe(legacy()['calendar-events']);
    expect(JSON.parse(t.local.map.get('calendar-native-migrated')!)).toMatchObject({ to: 'native:calendar/store' });
    const settings: any = await t.broker.call(CALENDAR, 'calendar.readSettings', {});
    expect(settings.result.settings).toEqual({ view: 'week', use24HourFormat: false });
  });

  it('reads events by local day, including events that span the range', async () => {
    const t = setup({ local: legacy() });
    const dec4: any = await t.broker.call(CALENDAR, 'calendar.read', { from: '2026-12-04', to: '2026-12-04' });
    expect(dec4.result.events.map((e: any) => e.title)).toEqual(['Exam']);
    const none: any = await t.broker.call(CALENDAR, 'calendar.read', { from: '2026-12-10', to: '2026-12-20' });
    expect(none.result.events).toEqual([]);
  });

  it('works on a fresh install with nothing saved anywhere', async () => {
    const t = setup();
    const added: any = await t.broker.call(CALENDAR, 'calendar.addEvent', { title: 'X', startDate: '2026-12-06T15:30', endDate: '2026-12-06T16:30' });
    expect(added.ok).toBe(true);
    const doc = await stored(t);
    expect(doc.events).toHaveLength(1);
    expect(doc.subjects.map((s: any) => s.id)).toEqual(['subject-study', 'subject-work', 'subject-personal', 'subject-health']);
  });

  it('adds, changes and removes events with every field, refreshes the page, and can be undone', async () => {
    const t = setup({ local: legacy() });
    const added: any = await t.broker.call(CALENDAR, 'calendar.addEvent', { title: 'Study', description: 'Chapter 3', startDate: '2026-12-06T14:30', endDate: '2026-12-06T15:30:00Z', color: 'purple', subjectId: 'custom-x', reminder: 'alarm' });
    expect(added.ok).toBe(true);
    let doc = await stored(t);
    const study = doc.events.at(-1);
    expect(study).toMatchObject({
      title: 'Study', description: 'Chapter 3', color: 'purple', subjectId: 'custom-x', reminder: 'alarm',
      startDate: new Date('2026-12-06T14:30').toISOString(), endDate: '2026-12-06T15:30:00.000Z',
    });
    expect(study.id).toMatch(/^evt-/);
    expect(t.channel.posted.at(-1)).toMatchObject({ type: 'notify', appId: CALENDAR, topic: 'calendar.refresh' });

    const changed = await t.broker.call(CALENDAR, 'calendar.updateEvent', { id: study.id, color: 'green', title: 'Study 2', reminder: 'off' });
    expect(changed.ok).toBe(true);
    doc = await stored(t);
    expect(doc.events.at(-1)).toMatchObject({ title: 'Study 2', color: 'green', description: 'Chapter 3', reminder: 'off', subjectId: 'custom-x' });

    const removed: any = await t.broker.call(CALENDAR, 'calendar.removeEvent', { id: 'evt-1764590000000' });
    expect(removed).toMatchObject({ ok: true, result: { removed: { title: 'Exam' } } });
    doc = await stored(t);
    expect(doc.events.map((e: any) => e.title)).toEqual(['Demo', 'Study 2']);

    const undone = await t.broker.undo(removed.undoId);
    expect(undone.ok).toBe(true);
    doc = await stored(t);
    expect(doc.events.map((e: any) => e.title)).toEqual(['Demo', 'Exam', 'Study 2']);
  });

  it('manages subjects', async () => {
    const t = setup({ local: legacy() });
    const added: any = await t.broker.call(CALENDAR, 'calendar.addSubject', { name: 'Lab' });
    expect(added.ok).toBe(true);
    let doc = await stored(t);
    const lab = doc.subjects.at(-1);
    expect(lab).toMatchObject({ name: 'Lab', custom: true });
    expect(lab.id).toMatch(/^custom-/);
    expect((await t.broker.call(CALENDAR, 'calendar.renameSubject', { id: lab.id, name: 'Lab work' })).ok).toBe(true);
    doc = await stored(t);
    expect(doc.subjects.at(-1).name).toBe('Lab work');
    expect((await t.broker.call(CALENDAR, 'calendar.removeSubject', { id: lab.id })).ok).toBe(true);
    doc = await stored(t);
    expect(doc.subjects.map((s: any) => s.id)).not.toContain(lab.id);
  });

  it('rejects bad input before asking the user', async () => {
    const t = setup({ local: legacy() });
    const bad = await t.broker.call(CALENDAR, 'calendar.addEvent', { title: 'X', startDate: 'tomorrow', endDate: '2026-12-06T15:30' });
    expect(bad).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' });
    const color = await t.broker.call(CALENDAR, 'calendar.addEvent', { title: 'X', startDate: '2026-12-06T15:30', endDate: '2026-12-06T15:30', color: 'pink' });
    expect(color).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' });
    const reminder = await t.broker.call(CALENDAR, 'calendar.addEvent', { title: 'X', startDate: '2026-12-06T15:30', endDate: '2026-12-06T15:30', reminder: 'loud' });
    expect(reminder).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' });
    expect(t.asks).toEqual([]);
    const subject = await t.broker.call(CALENDAR, 'calendar.addEvent', { title: 'X', startDate: '2026-12-06T15:30', endDate: '2026-12-06T15:30', subjectId: 'nope' });
    expect(subject.ok).toBe(false);
    const missing = await t.broker.call(CALENDAR, 'calendar.removeEvent', { id: 'evt-42' });
    expect(missing).toMatchObject({ ok: false, code: 'TOOL_NOT_FOUND' });
  });

  it('schedules, moves and cancels the native reminder or alarm after each agent change', async () => {
    let fake: ReturnType<typeof fakeNativeKit>;
    const t = setup({ local: legacy(), nativeKit: { get notifications() { return fake.nk.notifications; }, get alarms() { return fake.nk.alarms; } } });
    fake = fakeNativeKit(t.now);
    const added: any = await t.broker.call(CALENDAR, 'calendar.addEvent', { title: 'Viva', startDate: '2026-12-06T09:00:00Z', endDate: '2026-12-06T10:00:00Z', reminder: 'reminder' });
    expect(added.ok).toBe(true);
    const id = (await stored(t)).events.at(-1).id;
    expect(fake.pending).toHaveLength(1);
    expect(fake.pending[0]).toMatchObject({ title: 'Viva', schedule: { at: new Date('2026-12-06T09:00:00Z') }, extra: { nkSourceApp: CALENDAR, nkSourceName: 'Calendar', calendarEventId: id } });
    expect(fake.pending[0].extra.nkSetAt).toBe(t.now());
    const firstNotifId = fake.pending[0].id;

    await t.broker.call(CALENDAR, 'calendar.updateEvent', { id, startDate: '2026-12-06T11:00:00Z', endDate: '2026-12-06T12:00:00Z' });
    expect(fake.pending).toHaveLength(1);
    expect(fake.pending[0]).toMatchObject({ id: firstNotifId, schedule: { at: new Date('2026-12-06T11:00:00Z') } });

    await t.broker.call(CALENDAR, 'calendar.updateEvent', { id, reminder: 'alarm' });
    expect(fake.pending).toHaveLength(0);
    expect(fake.alarms).toHaveLength(1);
    expect(fake.alarms[0]).toMatchObject({ id: `calendar-evt:${id}`, at: Date.parse('2026-12-06T11:00:00Z'), title: 'Viva', extra: { calendarEventId: id, nkSourceName: 'Calendar' } });

    await t.broker.call(CALENDAR, 'calendar.removeEvent', { id });
    expect(fake.alarms).toHaveLength(0);
    expect(fake.pending).toHaveLength(0);
  });

  it('never rings for past events or demo events, and leaves other apps\' reminders alone', async () => {
    let fake: ReturnType<typeof fakeNativeKit>;
    const t = setup({ local: legacy(), nativeKit: { get notifications() { return fake.nk.notifications; }, get alarms() { return fake.nk.alarms; } } });
    fake = fakeNativeKit(t.now);
    fake.pending.push({ id: 1800000000, title: 'Other app', extra: { nkSourcePage: 'reminder.html' } });
    fake.alarms.push({ id: 'water', title: 'Drink', at: t.now() + 1e6, extra: {} });
    await t.broker.call(CALENDAR, 'calendar.addEvent', { title: 'Past', startDate: '2026-11-01T09:00:00Z', endDate: '2026-11-01T10:00:00Z', reminder: 'alarm' });
    await t.broker.call(CALENDAR, 'calendar.updateEvent', { id: 'evt-1', startDate: '2026-12-20T09:00:00Z', endDate: '2026-12-20T10:00:00Z', reminder: 'reminder' });
    expect(fake.pending.map((p) => p.title)).toEqual(['Other app']);
    expect(fake.alarms.map((a) => a.id)).toEqual(['water']);
  });
});

describe('Academic as a built-in page', () => {
  const prefs = { dept: 'all', cgpa: 3.2, credits: 60, rows: [{ id: 'r1', code: 'CSE 101', credits: 3, grade: 'A' }], desired: 3.5, future: 30 };

  it('reads and changes the CGPA calculator in vuhub.prefs.v1', async () => {
    const t = setup({ local: { 'vuhub.prefs.v1': JSON.stringify(prefs), 'vuhub.cache.v3': '{"x":1}' } });
    expect(await t.broker.call(ACADEMIC, 'academic.read', {})).toMatchObject({ ok: true, result: prefs });

    const set = await t.broker.call(ACADEMIC, 'academic.setCgpaInputs', { cgpa: 3.4, dept: 'cse' });
    expect(set).toMatchObject({ ok: true, result: { set: { cgpa: 3.4, dept: 'cse' } } });
    let doc = JSON.parse(t.local.map.get('vuhub.prefs.v1')!);
    expect(doc).toEqual({ ...prefs, cgpa: 3.4, dept: 'cse' });

    const added = await t.broker.call(ACADEMIC, 'academic.addCourse', { code: 'MAT 201', grade: 'B+' });
    expect(added.ok).toBe(true);
    doc = JSON.parse(t.local.map.get('vuhub.prefs.v1')!);
    expect(doc.rows.at(-1)).toMatchObject({ code: 'MAT 201', credits: 3, grade: 'B+' });
    expect(doc.rows.at(-1).id).toMatch(/^r/);

    await t.broker.call(ACADEMIC, 'academic.updateCourse', { id: 'r1', grade: 'A-' });
    await t.broker.call(ACADEMIC, 'academic.removeCourse', { id: doc.rows.at(-1).id });
    doc = JSON.parse(t.local.map.get('vuhub.prefs.v1')!);
    expect(doc.rows).toEqual([{ id: 'r1', code: 'CSE 101', credits: 3, grade: 'A-' }]);
    expect(t.local.map.get('vuhub.cache.v3')).toBe('{"x":1}');

    const undone = await t.broker.undo((set as any).undoId);
    expect(undone.ok).toBe(true);
    doc = JSON.parse(t.local.map.get('vuhub.prefs.v1')!);
    expect(doc).toMatchObject({ cgpa: 3.2, dept: 'all' });
    expect(t.channel.posted.filter((m) => m.type === 'notify').every((m: any) => m.topic === 'academic.refresh')).toBe(true);
  });

  it('set-fields needs at least one value and checks ranges', async () => {
    const t = setup({ local: { 'vuhub.prefs.v1': JSON.stringify(prefs) } });
    expect(await t.broker.call(ACADEMIC, 'academic.setCgpaInputs', {})).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' });
    expect(await t.broker.call(ACADEMIC, 'academic.setCgpaInputs', { cgpa: 5 })).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' });
  });
});

describe('local JSON store', () => {
  it('merges a change the page made in between instead of overwriting it', async () => {
    const local = memoryLocalStorage({ k: JSON.stringify({ a: 1, list: [1] }) });
    const store = createLocalJsonStore(local.storage, 'k', shardedStoreApi().merge3);
    const loaded = await store.load();
    expect(loaded).toEqual({ status: 'ok', data: { a: 1, list: [1] } });
    local.storage.setItem('k', JSON.stringify({ a: 1, b: 2, list: [1] }));
    const result: any = await store.commit({ a: 5, list: [1] });
    expect(result.merged).toBe(true);
    expect(JSON.parse(local.map.get('k')!)).toEqual({ a: 5, b: 2, list: [1] });
  });

  it('reports a broken value as corrupt and does not touch it', async () => {
    const local = memoryLocalStorage({ k: '{broken' });
    const store = createLocalJsonStore(local.storage, 'k');
    expect((await store.load()).status).toBe('corrupt');
    expect(local.map.get('k')).toBe('{broken');
  });
});

describe('built-in pages beside installed mini apps', () => {
  const miniManifest = (appId: string) => JSON.stringify({
    schemaVersion: 1, appId, skill: 'SKILL.md',
    storage: { 'n.data': { backend: 'sharded-json', directory: 'Data', path: 'notes/store', shardBy: {} } },
    tools: [{ name: 'n.read', description: 'Read notes.', access: 'read', execution: 'storage', storage: 'n.data', operation: { op: 'read' }, input: { type: 'object', properties: {} } }],
  });

  it('lists both, the built-in page wins its appId, and other mini apps keep their own data', async () => {
    const notesFs = memoryFs();
    await shardedStoreApi().createStore({ fs: notesFs.fs, dir: 'notes/store', shardBy: {} }).commit({ notes: ['hi'] });
    const notes: InstalledAgentApp = { appId: 'com.test.notes', name: 'Notes', enabled: true, manifest: parseAgentManifest(miniManifest('com.test.notes'), 'com.test.notes', '# Notes `n.read`'), skill: '# Notes `n.read`' };
    const profitMini: InstalledAgentApp = { appId: PROFIT, name: 'ProFit (mini app)', enabled: true, manifest: parseAgentManifest(readFileSync('examples/profit-mini-app/nativekit.agent.json', 'utf8'), PROFIT, 'x'), skill: 'x' };
    const miniSandbox = vi.fn((appId: string) => { expect(appId).toBe('com.test.notes'); return notesFs.fs; });
    const t = setup({ mini: { listApps: async () => [profitMini, notes], sandboxFs: miniSandbox } });
    await t.profitStore().commit(profitDoc());

    const tools = await t.broker.listTools();
    const apps = tools.map((tool: any) => `${tool.source}:${tool.appId}`);
    expect(new Set(apps)).toEqual(new Set([`builtin:${PROFIT}`, `builtin:${CALENDAR}`, `builtin:${ACADEMIC}`, 'miniapp:com.test.notes']));
    expect(tools.filter((tool: any) => tool.appId === PROFIT)).toHaveLength(5);
    expect((await t.broker.getSkill(PROFIT))).toBe(readFileSync('bridge/builtin-pages/profit/SKILL.md', 'utf8'));

    expect(await t.broker.call('com.test.notes', 'n.read', {})).toMatchObject({ ok: true, result: { notes: ['hi'] } });
    expect(await t.broker.call(PROFIT, 'profit.read', {})).toMatchObject({ ok: true, result: profitDoc() });
    expect(miniSandbox).toHaveBeenCalledTimes(1);

    const skipped = await t.deps.listSkipped!();
    expect(skipped).toEqual([{ appId: PROFIT, name: 'ProFit (mini app)', source: 'miniapp', reason: expect.stringMatching(/built-in page provides com\.akib\.profit/) }]);
  });

  it('miniapp_tools carries the source, and names the hidden mini app', async () => {
    const profitMini: InstalledAgentApp = { appId: PROFIT, name: 'ProFit (mini app)', enabled: true, manifest: parseAgentManifest(readFileSync('examples/profit-mini-app/nativekit.agent.json', 'utf8'), PROFIT, 'x'), skill: 'x' };
    const t = setup({ mini: { listApps: async () => [profitMini] } });
    const registered = new Map<string, any>();
    await registerAgentTools({ register: async (tool: any) => { registered.set(tool.name, tool); return { unregister: async () => {} }; } } as any, t.broker);
    const listed = await registered.get('miniapp_tools').execute({}, {});
    expect(listed.tools.length).toBe(19);
    expect(listed.tools[0]).toMatchObject({ appId: PROFIT, source: 'builtin', page: 'profit.html' });
    expect(listed.skipped).toHaveLength(1);
  });

  it('registers built-in page tools directly with valid function names (calendar_read works without discovery)', async () => {
    const t = setup({});
    const registered = new Map<string, any>();
    await registerAgentTools({ register: async (tool: any) => { registered.set(tool.name, tool); return { unregister: async () => {} }; } } as any, t.broker);
    for (const name of registered.keys()) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,44}$/);
    expect([...registered.keys()]).toEqual(expect.arrayContaining(['calendar_read', 'calendar_addEvent', 'calendar_removeEvent', 'calendar_listSubjects']));
    const read = await registered.get('calendar_read').execute({}, { sessionKey: 's' });
    expect(read.isError).not.toBe(true);
  });
});
