import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import '../bridge/nk-sharded-store.js';
import { memoryFs } from './helpers/memory-fs';

const lib = (globalThis as any).NKShardedStore;
const LIMIT = 1_835_008; // brokered filesystem write limit (bridge/app-browser.ts)

function profitDoc(days: number, noteBytes = 0) {
  const logs: Record<string, unknown> = {};
  const start = Date.UTC(2025, 0, 1);
  for (let i = 0; i < days; i++) {
    const date = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
    logs[`h1_${date}`] = { val: '1', note: 'x'.repeat(noteBytes), ts: i };
  }
  return { groups: [{ id: 'g1', name: 'General' }], habits: [{ id: 'h1', groupId: 'g1', name: 'Run', type: 'check' }], logs };
}

describe('nk-sharded-store', () => {
  it('ships byte-identical copies in the host bridge and the ProFit package', () => {
    expect(readFileSync('examples/profit-mini-app/nk-sharded-store.js', 'utf8')).toBe(readFileSync('bridge/nk-sharded-store.js', 'utf8'));
  });

  it('round-trips a document and shards logs by month', async () => {
    const mem = memoryFs();
    const store = lib.createStore({ fs: mem.fs, dir: 'app/store', shardBy: { logs: 'month' } });
    expect((await store.load()).status).toBe('empty');
    const doc = profitDoc(62);
    await store.commit(doc);
    const fresh = lib.createStore({ fs: mem.fs, dir: 'app/store', shardBy: { logs: 'month' } });
    const loaded = await fresh.load();
    expect(loaded.status).toBe('ok');
    expect(loaded.data).toEqual(doc);
    const pieces = Array.from(mem.files.keys()).filter((path) => path.startsWith('app/store/p/'));
    expect(pieces.some((path) => path.includes('logs.2025-01.'))).toBe(true);
    expect(pieces.some((path) => path.includes('logs.2025-03.'))).toBe(true);
    expect(pieces.some((path) => path.includes('core.'))).toBe(true);
  });

  it('keeps an empty sharded map and entries without a date', async () => {
    const mem = memoryFs();
    const store = lib.createStore({ fs: mem.fs, dir: 's', shardBy: { logs: 'month' } });
    await store.commit({ logs: {}, habits: [] });
    expect((await store.load()).data).toEqual({ logs: {}, habits: [] });
    await store.commit({ logs: { weird: 1 }, habits: [] });
    expect((await store.load()).data).toEqual({ logs: { weird: 1 }, habits: [] });
  });

  it('splits data far above the 1.75 MiB write limit into pieces under it, with no loss', async () => {
    const mem = memoryFs();
    const store = lib.createStore({ fs: mem.fs, dir: 'big', shardBy: { logs: 'month' } });
    // ~4.5 MB in a single month: one shard, several pieces.
    const doc = profitDoc(28, 160_000);
    expect(JSON.stringify(doc).length).toBeGreaterThan(LIMIT * 2);
    await store.commit(doc);
    for (const [path, file] of mem.files) expect(Buffer.byteLength(file.text, 'utf8'), path).toBeLessThanOrEqual(LIMIT);
    const pieces = Array.from(mem.files.keys()).filter((path) => path.includes('/p/logs.2025-01.'));
    expect(pieces.length).toBeGreaterThan(2);
    expect((await lib.createStore({ fs: mem.fs, dir: 'big', shardBy: { logs: 'month' } }).load()).data).toEqual(doc);
  });

  it('never splits inside a multi-byte character', () => {
    const text = 'আমার ডেটা 😀'.repeat(500);
    const pieces = lib.splitText(text, 1000);
    expect(pieces.join('')).toBe(text);
    for (const piece of pieces) {
      expect(Buffer.byteLength(piece, 'utf8')).toBeLessThanOrEqual(1000);
      expect(lib.utf8Length(piece)).toBe(Buffer.byteLength(piece, 'utf8'));
    }
  });

  it('rewrites only the shards that changed', async () => {
    const mem = memoryFs();
    const store = lib.createStore({ fs: mem.fs, dir: 's', shardBy: { logs: 'month' } });
    const doc = profitDoc(90);
    await store.commit(doc);
    (doc.logs as any)['h1_2025-03-31'] = { val: '0' };
    const result = await store.commit(doc);
    expect(result.written).toBe(1);
  });

  it('a failed write at any step leaves the previous version readable', async () => {
    const doc1 = profitDoc(40);
    const doc2 = { ...profitDoc(70), habits: [{ id: 'h1', name: 'Changed' }] };
    for (let failAt = 1; failAt <= 8; failAt++) {
      const mem = memoryFs();
      const store = lib.createStore({ fs: mem.fs, dir: 's', shardBy: { logs: 'month' } });
      await store.commit(doc1);
      mem.failWrites((_, count) => count === failAt);
      const outcome = await store.commit(doc2).then(() => 'ok', (error: any) => error.code);
      mem.failWrites();
      const loaded = await lib.createStore({ fs: mem.fs, dir: 's', shardBy: { logs: 'month' } }).load();
      if (outcome === 'ok') expect(loaded.data).toEqual(doc2);
      else {
        expect(outcome).toBe('STORE_WRITE_FAILED');
        expect(loaded.status).toBe('ok');
        expect(loaded.data).toEqual(doc1);
      }
    }
  });

  it('detects a write that did not land (read-back verification)', async () => {
    const mem = memoryFs();
    const store = lib.createStore({ fs: mem.fs, dir: 's' });
    mem.corruptReads((path) => (path.endsWith('meta-a.json') ? '{"torn' : undefined));
    await expect(store.commit({ a: 1 })).rejects.toMatchObject({ code: 'STORE_WRITE_FAILED' });
  });

  it('falls back to the older slot when the newest is corrupt, and keeps every file', async () => {
    const mem = memoryFs({ now: () => 10 ** 12 });
    const store = lib.createStore({ fs: mem.fs, dir: 's', gcGraceMs: 0, now: () => 10 ** 12 });
    await store.commit({ v: 1 });
    await store.commit({ v: 2 });
    const newest = JSON.parse(mem.files.get('s/meta-b.json')!.text).seq === 2 ? 's/meta-b.json' : 's/meta-a.json';
    mem.files.set(newest, { text: '{ not json', mtime: 0 });
    const reader = lib.createStore({ fs: mem.fs, dir: 's', gcGraceMs: 0, now: () => 10 ** 12 });
    const loaded = await reader.load();
    expect(loaded.status).toBe('recovered');
    expect(loaded.data).toEqual({ v: 1 });
    expect(reader.quarantined).toBe(true);
    const before = mem.files.size;
    await reader.commit({ v: 3 });
    expect(mem.files.size).toBeGreaterThan(before - 1); // nothing collected while quarantined
    expect((await lib.createStore({ fs: mem.fs, dir: 's' }).load()).data).toEqual({ v: 3 });
  });

  it('reports corrupt when nothing is readable instead of pretending it is empty', async () => {
    const mem = memoryFs();
    const store = lib.createStore({ fs: mem.fs, dir: 's' });
    await store.commit({ v: 1 });
    for (const path of mem.files.keys()) if (path.includes('/p/')) mem.files.set(path, { text: '{"v":2}', mtime: 0 });
    const loaded = await lib.createStore({ fs: mem.fs, dir: 's' }).load();
    expect(loaded.status).toBe('corrupt');
    expect(loaded.data).toBeNull();
  });

  it('collects unreferenced pieces only after the grace period', async () => {
    let clock = 1_700_000_000_000;
    const mem = memoryFs({ now: () => clock });
    const store = lib.createStore({ fs: mem.fs, dir: 's', gcGraceMs: 1000, now: () => clock });
    await store.commit({ v: 1 });
    clock += 10;
    await store.commit({ v: 2 });
    clock += 10;
    await store.commit({ v: 3 });
    const piecesNow = Array.from(mem.files.keys()).filter((p) => p.includes('/p/')).length;
    expect(piecesNow).toBe(3);
    clock += 5000;
    await store.commit({ v: 4 });
    const kept = Array.from(mem.files.keys()).filter((p) => p.includes('/p/')).length;
    expect(kept).toBe(2); // v3 (other slot) and v4
    expect((await lib.createStore({ fs: mem.fs, dir: 's' }).load()).data).toEqual({ v: 4 });
  });

  it('collects garbage on platforms without mtime, after the grace period this store observed', async () => {
    let clock = 1_700_000_000_000;
    const mem = memoryFs({ now: () => clock });
    const fs = { ...mem.fs, list: async (dir: string) => (await mem.fs.list(dir)).map(({ name }) => ({ name })) };
    const store = lib.createStore({ fs, dir: 's', gcGraceMs: 1000, now: () => clock });
    for (let v = 1; v <= 4; v++) { await store.commit({ v }); clock += 10; }
    expect(Array.from(mem.files.keys()).filter((p) => p.includes('/p/')).length).toBe(4);
    clock += 5000;
    await store.commit({ v: 5 });
    // v1, v2 were seen unreferenced long enough ago; v3 only just now.
    expect(Array.from(mem.files.keys()).filter((p) => p.includes('/p/')).length).toBe(3);
    clock += 5000;
    await store.collectGarbage();
    expect(Array.from(mem.files.keys()).filter((p) => p.includes('/p/')).length).toBe(2);
    expect((await lib.createStore({ fs, dir: 's' }).load()).data).toEqual({ v: 5 });
  });

  it('merges a concurrent writer three-way instead of overwriting it', async () => {
    const mem = memoryFs();
    const app = lib.createStore({ fs: mem.fs, dir: 's', shardBy: { logs: 'month' } });
    await app.load();
    const base = { habits: [{ id: 'h1', name: 'Run' }], logs: { 'h1_2026-12-01': { val: '1' } }, theme: 'light' };
    await app.commit(base);
    // The host (agent tool) writes in between.
    const host = lib.createStore({ fs: mem.fs, dir: 's', shardBy: { logs: 'month' } });
    const hostDoc = (await host.load()).data;
    hostDoc.logs['h1_2026-12-02'] = { val: '1' };
    hostDoc.habits.push({ id: 'h2', name: 'Read' });
    await host.commit(hostDoc);
    // The app saves its own edit without having seen the host write.
    const result = await app.commit({ ...base, theme: 'dark', logs: { ...base.logs, 'h1_2026-11-30': { val: '1' } } });
    expect(result.merged).toBe(true);
    expect(result.data.theme).toBe('dark');
    expect(Object.keys(result.data.logs).sort()).toEqual(['h1_2026-11-30', 'h1_2026-12-01', 'h1_2026-12-02']);
    expect(result.data.habits.map((h: any) => h.id)).toEqual(['h1', 'h2']);
    // replace: true (import) overwrites instead.
    const replaced = await host.commit({ habits: [], logs: {} }, { replace: true });
    expect(replaced.merged).toBe(false);
    expect((await lib.createStore({ fs: mem.fs, dir: 's', shardBy: { logs: 'month' } }).load()).data).toEqual({ habits: [], logs: {} });
  });

  it('merge3 keeps deletions from either side and lets ours win a true conflict', () => {
    const base = { logs: { a: 1, b: 1 }, list: [{ id: 'x', v: 1 }, { id: 'y', v: 1 }], n: 1 };
    const ours = { logs: { a: 2, b: 1 }, list: [{ id: 'x', v: 2 }, { id: 'y', v: 1 }], n: 2 };
    const theirs = { logs: { a: 3 }, list: [{ id: 'x', v: 3 }], n: 3 };
    expect(lib.merge3(base, ours, theirs, { logs: 'month' })).toEqual({ logs: { a: 2 }, list: [{ id: 'x', v: 2 }], n: 2 });
  });

  it('refuses to commit over existing data before load()', async () => {
    const mem = memoryFs();
    await lib.createStore({ fs: mem.fs, dir: 's' }).commit({ a: 1 });
    await expect(lib.createStore({ fs: mem.fs, dir: 's' }).commit({ b: 1 })).rejects.toMatchObject({ code: 'STORE_NOT_LOADED' });
  });
});
