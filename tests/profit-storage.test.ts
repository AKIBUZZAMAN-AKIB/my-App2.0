import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import '../examples/profit-mini-app/nk-sharded-store.js';
import '../examples/profit-mini-app/profit-storage.js';
import { memoryFs } from './helpers/memory-fs';

const PS = (globalThis as any).ProFitStorage;
const lib = (globalThis as any).NKShardedStore;
const LIMIT = 1_835_008;

/** A NativeKit filesystem over the in-memory store, shaped like NK.filesystem. */
function fakeNk(mem = memoryFs()) {
  const reads: string[] = [];
  const nk = {
    filesystem: {
      readFile: vi.fn(async ({ path }: any) => {
        reads.push(path);
        const text = await mem.fs.read(path);
        if (text == null) throw new Error('File does not exist');
        return { data: text };
      }),
      writeFile: vi.fn(async ({ path, data }: any) => {
        if (Buffer.byteLength(data, 'utf8') > LIMIT) throw new Error(`Filesystem write exceeds ${LIMIT} bytes`);
        await mem.fs.write(path, data);
        return { path };
      }),
      deleteFile: vi.fn(async ({ path }: any) => mem.fs.remove(path)),
      stat: vi.fn(async ({ path }: any) => { if ((await mem.fs.read(path)) == null) throw new Error('missing'); return { type: 'file' }; }),
      readdir: vi.fn(async ({ path }: any) => ({ files: await mem.fs.list(path) })),
    },
  };
  return { nk, mem, reads };
}

function fakeIdb(initial: unknown = null) {
  const state: { data: unknown; marker: unknown; puts: number } = { data: initial, marker: null, puts: 0 };
  return {
    state,
    get: vi.fn(async () => state.data),
    put: vi.fn(async (value: unknown) => { state.data = value; state.puts++; return true; }),
    getMarker: vi.fn(async () => state.marker),
    mark: vi.fn(async (info: unknown) => { state.marker = info; return true; }),
  };
}

const legacy = () => ({ groups: [{ id: 'g1', name: 'General' }], habits: [{ id: 'h1', groupId: 'g1', name: 'Run', type: 'check' }], logs: { 'h1_2026-11-30': { val: '1', note: '', ts: 1 } } });

function harness(options: { nk?: any; idb?: any; importMiniApp?: boolean } = {}) {
  let app: any = null;
  const errors: string[] = [];
  const notices: string[] = [];
  const storage = PS.create({
    nk: options.nk === undefined ? fakeNk().nk : options.nk,
    idb: options.idb ?? fakeIdb(),
    lib,
    getData: () => app,
    setData: (next: any) => { app = next; },
    onError: (message: string) => errors.push(message),
    onNotice: (message: string) => notices.push(message),
    importMiniApp: options.importMiniApp,
  });
  return { storage, errors, notices, get app() { return app; }, set app(value) { app = value; } };
}

describe('ProFit storage: index.html wiring', () => {
  const html = readFileSync('examples/profit-mini-app/index.html', 'utf8');
  it('loads the storage scripts before the app script and has no direct IndexedDB code left', () => {
    expect(html.indexOf('<script src="nk-sharded-store.js"></script>')).toBeGreaterThan(-1);
    expect(html.indexOf('<script src="profit-storage.js"></script>')).toBeGreaterThan(html.indexOf('nk-sharded-store.js'));
    expect(html).not.toMatch(/indexedDB\.open/);
    expect(html).toMatch(/ProFitStorage\.create/);
  });
  it('reloads after an import only once the replacing save has resolved true', () => {
    expect(html).toMatch(/save\(\{ replace: true \}\)\)\.then\(\(ok\) => \{\s*if \(ok\)/);
  });
  it('listens for profit.refresh and answers analytics requests', () => {
    expect(html).toMatch(/'profit\.refresh'/);
    expect(html).toMatch(/'agent\.tool\.profit\.analytics'/);
    expect(html).toMatch(/NK\.apps\.reply\(env\.id/);
  });
});

describe('ProFit storage: migration', () => {
  let original: any;
  beforeAll(() => { original = legacy(); });

  it('copies IndexedDB data to native once, verifies it, and marks (not deletes) the old copy', async () => {
    const native = fakeNk();
    const idb = fakeIdb(legacy());
    const h = harness({ nk: native.nk, idb });
    expect(await h.storage.load()).toEqual(original);
    expect(h.storage.status).toBe('migrated');
    expect(idb.state.marker).toMatchObject({ migratedToNative: expect.any(String) });
    expect(idb.state.data).toEqual(original);
    expect(JSON.parse((await native.mem.fs.read('profit/store/migration.json'))!)).toMatchObject({ from: 'indexeddb' });

    // Second launch: native data is used, IndexedDB is not read again.
    idb.get.mockClear();
    const again = harness({ nk: native.nk, idb });
    expect(await again.storage.load()).toEqual(original);
    expect(again.storage.status).toBe('ok');
    expect(idb.get).not.toHaveBeenCalled();
  });

  it('leaves IndexedDB untouched and retries next launch when the native write fails', async () => {
    const native = fakeNk();
    const idb = fakeIdb(legacy());
    native.mem.failWrites(() => true);
    const h = harness({ nk: native.nk, idb });
    expect(await h.storage.load()).toEqual(original);
    expect(h.storage.status).toBe('migration-failed');
    expect(h.errors.join(' ')).toMatch(/Could not move your data/);
    expect(idb.state.marker).toBeNull();
    expect(await native.mem.fs.read('profit/store/migration.json')).toBeNull();

    native.mem.failWrites();
    const next = harness({ nk: native.nk, idb });
    expect(await next.storage.load()).toEqual(original);
    expect(next.storage.status).toBe('migrated');
  });

  it('does not mark the old copy when the read-back differs', async () => {
    const native = fakeNk();
    const idb = fakeIdb(legacy());
    native.mem.corruptReads((path) => (path.includes('/p/core.') ? '{"groups":[]}' : undefined));
    const h = harness({ nk: native.nk, idb });
    await h.storage.load();
    expect(h.storage.status).toBe('migration-failed');
    expect(idb.state.marker).toBeNull();
  });

  it('migrates the v1 single file (profit/main.json) and deletes it only after the verified write', async () => {
    const native = fakeNk();
    await native.mem.fs.write('profit/main.json', JSON.stringify(legacy()));
    const h = harness({ nk: native.nk, idb: fakeIdb(null) });
    expect(await h.storage.load()).toEqual(original);
    expect(await native.mem.fs.read('profit/main.json')).toBeNull();
    expect(JSON.parse((await native.mem.fs.read('profit/store/migration.json'))!)).toMatchObject({ from: 'native-v1' });
  });

  it('ignores a corrupt v1 file (kept as is) and corrupt or foreign IndexedDB data', async () => {
    const native = fakeNk();
    await native.mem.fs.write('profit/main.json', '{ broken');
    const h = harness({ nk: native.nk, idb: fakeIdb({ not: 'profit' }) });
    expect(await h.storage.load()).toBeNull();
    expect(h.notices.join(' ')).toMatch(/could not be read/);
    expect(await native.mem.fs.read('profit/main.json')).toBe('{ broken');
  });

  it('reports unreadable native data and does not migrate stale IndexedDB data over it silently', async () => {
    const native = fakeNk();
    const first = harness({ nk: native.nk, idb: fakeIdb(null) });
    await first.storage.load();
    first.app = legacy();
    await first.storage.save();
    for (const path of native.mem.files.keys()) if (path.includes('/p/')) native.mem.files.set(path, { text: 'garbage', mtime: 0 });
    const h = harness({ nk: native.nk, idb: fakeIdb(null) });
    expect(await h.storage.load()).toBeNull();
    expect(h.storage.status).toBe('corrupt');
    expect(h.errors.join(' ')).toMatch(/could not be read/);
  });
});

describe('ProFit storage: fallback, saves, import, size', () => {
  it('uses IndexedDB when NativeKit is not there', async () => {
    const idb = fakeIdb(legacy());
    const h = harness({ nk: null, idb });
    expect(h.storage.native).toBe(false);
    expect(await h.storage.load()).toEqual(legacy());
    h.app = { ...legacy(), habits: [] };
    await expect(h.storage.save()).resolves.toBe(true);
    expect(idb.state.data).toEqual({ ...legacy(), habits: [] });
  });

  it('coalesces saves requested while a write is waiting into one write of the latest data', async () => {
    const native = fakeNk();
    const h = harness({ nk: native.nk, idb: fakeIdb(null) });
    await h.storage.load();
    h.app = legacy();
    const first = h.storage.save();
    h.app = { ...legacy(), habits: [{ id: 'h1', name: 'A' }] };
    const second = h.storage.save();
    h.app = { ...legacy(), habits: [{ id: 'h1', name: 'B' }] };
    const third = h.storage.save();
    expect(second).toBe(third);
    expect(await Promise.all([first, second, third])).toEqual([true, true, true]);
    const metaWrites = native.mem.log.filter((line) => /meta-[ab]\.json$/.test(line)).length;
    expect(metaWrites).toBeLessThanOrEqual(2);
    const loaded = await lib.createStore({ fs: native.mem.fs, dir: 'profit/store', shardBy: { logs: 'month' } }).load();
    expect(loaded.data.habits[0].name).toBe('B');
  });

  it('does not save before load (no overwrite of data it has not seen)', async () => {
    const h = harness();
    h.app = legacy();
    await expect(h.storage.save()).resolves.toBe(false);
  });

  it('import (replace) overwrites changes another writer made; a normal save merges them', async () => {
    const native = fakeNk();
    const h = harness({ nk: native.nk, idb: fakeIdb(null) });
    await h.storage.load();
    h.app = legacy();
    await h.storage.save();
    const host = lib.createStore({ fs: native.mem.fs, dir: 'profit/store', shardBy: { logs: 'month' } });
    const doc = (await host.load()).data;
    doc.logs['h1_2026-12-01'] = { val: '1' };
    await host.commit(doc);

    h.app = { ...legacy(), habits: [...legacy().habits, { id: 'h2', name: 'Read' }] };
    await expect(h.storage.save()).resolves.toBe(true);
    expect(Object.keys(h.app.logs)).toContain('h1_2026-12-01'); // merged into what is on screen
    expect(h.app.habits.map((x: any) => x.id)).toEqual(['h1', 'h2']);

    await host.load();
    const changed = (await host.load()).data;
    changed.logs['h1_2026-12-02'] = { val: '1' };
    await host.commit(changed);
    const imported = { groups: [], habits: [], logs: {} };
    h.app = imported;
    await expect(h.storage.save({ replace: true })).resolves.toBe(true);
    expect((await lib.createStore({ fs: native.mem.fs, dir: 'profit/store', shardBy: { logs: 'month' } }).load()).data).toEqual(imported);
  });

  it('stores logs far above the 1.75 MiB single-write limit without losing anything', async () => {
    const native = fakeNk();
    const h = harness({ nk: native.nk, idb: fakeIdb(null) });
    await h.storage.load();
    const logs: Record<string, unknown> = {};
    for (let i = 0; i < 3 * 365; i++) {
      const date = new Date(Date.UTC(2024, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
      logs[`h1_${date}`] = { val: '1', note: 'n'.repeat(4000), ts: i };
    }
    h.app = { ...legacy(), logs };
    expect(JSON.stringify(h.app).length).toBeGreaterThan(LIMIT * 2);
    await expect(h.storage.save()).resolves.toBe(true);
    expect(h.errors).toEqual([]);
    const again = harness({ nk: native.nk, idb: fakeIdb(null) });
    expect(await again.storage.load()).toEqual({ ...legacy(), logs });
  });

  it('reports a full sandbox clearly, resolves false, and keeps the last good data', async () => {
    const native = fakeNk();
    const h = harness({ nk: native.nk, idb: fakeIdb(null) });
    await h.storage.load();
    h.app = legacy();
    await h.storage.save();
    native.mem.failWrites(() => true);
    h.app = { ...legacy(), habits: [] };
    await expect(h.storage.save()).resolves.toBe(false);
    expect(h.errors.join(' ')).toMatch(/Storage is full/);
    native.mem.failWrites();
    const again = harness({ nk: native.nk, idb: fakeIdb(null) });
    expect(await again.storage.load()).toEqual(legacy());
  });
});

describe('ProFit built-in page: takes in the data from the ProFit mini app', () => {
  const MINI = 'nativekit-app-browser/com.akib.profit/profit/store';
  const miniStore = (mem: any) => lib.createStore({ fs: mem.fs, dir: MINI, shardBy: { logs: 'month' } });
  const ownStore = (mem: any) => lib.createStore({ fs: mem.fs, dir: 'profit/store', shardBy: { logs: 'month' } });

  it('the built-in page asks for it, the mini app page does not', () => {
    expect(readFileSync('www/profit.html', 'utf8')).toMatch(/importMiniApp: true/);
    expect(readFileSync('examples/profit-mini-app/index.html', 'utf8')).not.toMatch(/importMiniApp/);
  });

  it('copies the mini-app data when the built-in store is empty, and only once', async () => {
    const native = fakeNk();
    await miniStore(native.mem).commit(legacy());
    const page = harness({ nk: native.nk, importMiniApp: true });
    expect(await page.storage.load()).toEqual(legacy());
    expect(page.notices.join(' ')).toMatch(/moved here/);
    expect((await ownStore(native.mem).load()).data).toEqual(legacy());
    // The user deletes a log in the page; the unchanged mini-app copy does not bring it back.
    const edited = { ...legacy(), logs: {} };
    await ownStore(native.mem).commit(edited, { replace: true });
    const again = harness({ nk: native.nk, importMiniApp: true });
    expect(await again.storage.load()).toEqual(edited);
    expect(again.notices).toEqual([]);
  });

  it('merges a mini-app copy that changed since, keeping the built-in data', async () => {
    const native = fakeNk();
    const own = { ...legacy(), habits: [...legacy().habits, { id: 'h2', groupId: 'g1', name: 'Read', type: 'check' }] };
    await ownStore(native.mem).commit(own);
    const mini = { ...legacy(), logs: { ...legacy().logs, 'h1_2026-12-01': { val: '1', note: '', ts: 7 } } };
    await miniStore(native.mem).commit(mini);
    const page = harness({ nk: native.nk, importMiniApp: true });
    const data = await page.storage.load();
    expect(data.habits.map((h: any) => h.id)).toEqual(['h1', 'h2']);
    expect(Object.keys(data.logs).sort()).toEqual(['h1_2026-11-30', 'h1_2026-12-01']);
    expect(page.notices.join(' ')).toMatch(/merged/);
  });

  it('leaves everything alone when there is no mini-app data', async () => {
    const native = fakeNk();
    const page = harness({ nk: native.nk, importMiniApp: true });
    expect(await page.storage.load()).toBeNull();
    expect([...native.mem.files.keys()]).toEqual([]);
  });

  it('merge keeps every item and lets the newer log win', () => {
    const merged = PS.mergeDocuments(
      { groups: [{ id: 'g1' }], habits: [{ id: 'a', n: 1 }], logs: { k: { ts: 5, val: 'old' }, x: { ts: 1 } }, extra: 1 },
      { groups: [{ id: 'g2' }], habits: [{ id: 'a', n: 2 }, { id: 'b' }], logs: { k: { ts: 9, val: 'new' }, y: { ts: 1 } } },
    );
    expect(merged).toEqual({ groups: [{ id: 'g1' }, { id: 'g2' }], habits: [{ id: 'a', n: 2 }, { id: 'b' }], logs: { k: { ts: 9, val: 'new' }, x: { ts: 1 }, y: { ts: 1 } }, extra: 1 });
    const older = PS.mergeDocuments({ groups: [], habits: [], logs: { k: { ts: 9, val: 'mine' } } }, { groups: [], habits: [], logs: { k: { ts: 2, val: 'theirs' } } });
    expect(older.logs.k.val).toBe('mine');
  });
});
