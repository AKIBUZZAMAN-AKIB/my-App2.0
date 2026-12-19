// ProFit mini app (examples/profit-mini-app) in a real Chromium: real IndexedDB, the real
// index.html, and a fake NativeKit whose filesystem keeps files in IndexedDB
// (so they survive reloads, like the native sandbox does).
// Covers: plain-browser IndexedDB fallback, IndexedDB -> native migration (verified, marker,
// old data kept, runs once), failed migration keeps the old copy and retries, saves land in
// native storage, import replaces the data and reloads only after the save, profit.refresh
// reloads the UI, the analytics request is answered with apps.reply.
// Run: node tools/agent-html-tests/profit-mini-app.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('./pw.js');

const ROOT = path.resolve(__dirname, '../../examples/profit-mini-app');
const results = [];
const check = (name, ok, extra = '') => { results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${extra && !ok ? ' :: ' + extra : ''}`); return ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serve() {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json' };
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Installed before the page scripts when window.__withNK is set in sessionStorage.
// Files live in IndexedDB, not localStorage: the large-history backup parts plus the
// sharded store exceed the localStorage quota, which the real native sandbox does not
// have, and the restore then failed for a reason that cannot happen on device.
function fakeNativeKit() {
  if (sessionStorage.getItem('withNK') !== '1') return;
  const failWrites = () => sessionStorage.getItem('failWrites') === '1';
  const LIMIT = 1835008;
  const listeners = [];
  window.__replies = [];
  window.__deliver = (env) => listeners.forEach((fn) => fn(env));
  const idb = () => new Promise((resolve, reject) => {
    const req = indexedDB.open('fakeNativeFsDb', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = async (mode, run) => {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const t = db.transaction('files', mode);
      const out = run(t.objectStore('files'));
      t.oncomplete = () => { db.close(); resolve(out.result); };
      t.onerror = () => { db.close(); reject(t.error); };
    });
  };
  const get = (path) => tx('readonly', (s) => s.get(path));
  window.__fakeFsKeys = () => tx('readonly', (s) => s.getAllKeys());
  const nk = {
    filesystem: {
      async readFile({ path }) { const f = await get(path); if (!f) throw new Error('File does not exist'); return { data: f.text }; },
      async writeFile({ path, data }) {
        if (failWrites()) throw new Error('Sandbox filesystem quota exceeded');
        if (new TextEncoder().encode(data).byteLength > LIMIT) throw new Error('write exceeds limit');
        await tx('readwrite', (s) => s.put({ text: data, mtime: Date.now() }, path));
        return { path };
      },
      async deleteFile({ path }) { await tx('readwrite', (s) => s.delete(path)); },
      async stat({ path }) { if (!(await get(path))) throw new Error('missing'); return { type: 'file', size: 1 }; },
      async readdir({ path }) {
        const prefix = path + '/';
        const keys = await window.__fakeFsKeys();
        const files = [];
        for (const p of keys) {
          if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
            files.push({ name: p.slice(prefix.length), type: 'file', mtime: (await get(p))?.mtime || 0 });
          }
        }
        return { files };
      },
    },
    apps: {
      onMessage(fn) { listeners.push(fn); return () => {}; },
      async reply(id, payload, options) { window.__replies.push({ id, payload, options }); return { delivered: true }; },
    },
  };
  window.NativeKit = { ready: async () => nk };
}

const legacy = {
  groups: [{ id: 'g1', name: 'General', color: '#3b82f6' }],
  habits: [{ id: 'hlegacy', groupId: 'g1', name: 'Legacy Habit', type: 'check', target: 1, minTarget: 0, freq: { weekDays: [0, 1, 2, 3, 4, 5, 6], monthDays: [] }, growth: { enabled: false, freq: 7, step: 1, unit: 'val' } }],
  logs: { 'hlegacy_2026-11-30': { val: '1', note: '', ts: 1 } },
};

const idbRead = (p, key) => p.evaluate((k) => new Promise((resolve) => {
  const req = indexedDB.open('ProFitDB', 1);
  req.onupgradeneeded = (e) => { const d = e.target.result; if (!d.objectStoreNames.contains('data')) d.createObjectStore('data'); };
  req.onsuccess = (e) => { const d = e.target.result; const g = d.transaction(['data'], 'readonly').objectStore('data').get(k); g.onsuccess = () => { d.close(); resolve(g.result === undefined ? null : g.result); }; g.onerror = () => resolve(null); };
  req.onerror = () => resolve(null);
}), key);
const idbWrite = (p, value) => p.evaluate((v) => new Promise((resolve) => {
  const req = indexedDB.open('ProFitDB', 1);
  req.onupgradeneeded = (e) => { const d = e.target.result; if (!d.objectStoreNames.contains('data')) d.createObjectStore('data'); };
  req.onsuccess = (e) => { const d = e.target.result; const tx = d.transaction(['data'], 'readwrite'); tx.objectStore('data').put(v, 'main'); tx.oncomplete = () => { d.close(); resolve(true); }; };
}), value);
const nativeFiles = (p) => p.evaluate(() => window.__fakeFsKeys());
const nativeDoc = (p) => p.evaluate(async () => {
  const nk = await window.NativeKit.ready();
  const fsx = window.ProFitStorage.nativeFs(nk);
  const r = await window.NKShardedStore.createStore({ fs: fsx, dir: 'profit/store', shardBy: { logs: 'month' } }).load();
  return r;
});
const appState = (p) => p.evaluate(() => (typeof app === 'undefined' ? null : JSON.parse(JSON.stringify(app))));
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await sleep(100); } };

(async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/index.html`;
  const browser = await chromium.launch();
  const errors = [];
  try {
    const ctx = await browser.newContext();
    await ctx.addInitScript(fakeNativeKit);
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(String(e && e.message || e)));

    // 1. Plain browser: IndexedDB fallback, default data saved there.
    await p.goto(base);
    await waitFor(async () => (await appState(p))?.habits?.length);
    const saved = await waitFor(() => idbRead(p, 'main'));
    check('plain browser saves to IndexedDB', !!saved && Array.isArray(saved.habits), JSON.stringify(saved));
    check('plain browser: no native files', (await p.evaluate(() => !window.NativeKit)));

    // 2. Legacy IndexedDB data + NativeKit appears: migration with a failing native write first.
    await idbWrite(p, legacy);
    await p.evaluate(async () => { sessionStorage.setItem('withNK', '1'); sessionStorage.setItem('failWrites', '1'); await new Promise((resolve) => { const req = indexedDB.deleteDatabase('fakeNativeFsDb'); req.onsuccess = req.onerror = req.onblocked = () => resolve(); }); });
    await p.reload();
    const shown = await waitFor(async () => (await appState(p))?.habits?.[0]?.id === 'hlegacy');
    check('failed migration still shows the old data', !!shown);
    check('failed migration does not mark IndexedDB', (await idbRead(p, 'migratedToNative')) === null);
    check('failed migration leaves IndexedDB data', (await idbRead(p, 'main'))?.habits?.[0]?.id === 'hlegacy');

    // 3. Next launch, writes work: migrated once, verified, IndexedDB marked but kept.
    await p.evaluate(() => sessionStorage.removeItem('failWrites'));
    await p.reload();
    await waitFor(async () => (await appState(p))?.habits?.[0]?.id === 'hlegacy');
    const marker = await waitFor(() => idbRead(p, 'migratedToNative'));
    check('migration marks IndexedDB', !!marker && !!marker.migratedToNative, JSON.stringify(marker));
    check('IndexedDB data kept after migration', (await idbRead(p, 'main'))?.habits?.[0]?.id === 'hlegacy');
    const doc = await nativeDoc(p);
    check('native store holds the migrated data', doc.status === 'ok' && doc.data.habits[0].id === 'hlegacy' && !!doc.data.logs['hlegacy_2026-11-30'], JSON.stringify(doc).slice(0, 300));
    check('migration marker file written', (await nativeFiles(p)).includes('profit/store/migration.json'));

    // 4. A change saves to native, not IndexedDB.
    await p.evaluate(async () => { app.habits[0].name = 'Renamed'; await save(); });
    const afterSave = await nativeDoc(p);
    check('save lands in native storage', afterSave.data.habits[0].name === 'Renamed');
    check('IndexedDB untouched by native saves', (await idbRead(p, 'main'))?.habits?.[0]?.name === 'Legacy Habit');

    // 5. Reload: native data wins, IndexedDB is not migrated again.
    await idbWrite(p, { ...legacy, habits: [{ ...legacy.habits[0], name: 'Stale' }] });
    await p.reload();
    const reloaded = await waitFor(async () => (await appState(p))?.habits?.[0]?.name);
    check('native data used after reload, no second migration', reloaded === 'Renamed', String(reloaded));

    // 6. The menu: one #modalMenu, Create / Guide / Data sections, the tour still points at New Habit.
    await p.evaluate(() => openMenu());
    const menu = await p.evaluate(() => {
      const menus = document.querySelectorAll('#modalMenu');
      const visible = (sel) => { const el = document.querySelector(sel); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const tourTarget = document.querySelector('#modalMenu .m-body button.btn-primary');
      return {
        count: menus.length,
        nestedModal: !!document.querySelector('#modalMenu .modal-overlay'),
        sections: [...document.querySelectorAll('#modalMenu .section-title')].map((el) => el.textContent.trim()),
        backup: visible('#btnBackup'), csv: visible('#btnExportCsv'), restore: visible('#btnRestore'),
        fileInHidden: getComputedStyle(document.getElementById('fileIn')).display === 'none',
        tour: tourTarget && tourTarget.textContent.trim(),
        overlays: document.querySelectorAll('.modal-overlay').length,
        uniqueIds: (() => { const ids = [...document.querySelectorAll('[id]')].map((el) => el.id); return ids.length === new Set(ids).size; })(),
      };
    });
    check('menu exists once, no nested modal', menu.count === 1 && !menu.nestedModal, JSON.stringify(menu));
    check('menu sections Create, Guide, Data', JSON.stringify(menu.sections) === JSON.stringify(['Create', 'Guide', 'Data']), JSON.stringify(menu.sections));
    check('Backup, Export CSV and Restore buttons visible', menu.backup && menu.csv && menu.restore && menu.fileInHidden, JSON.stringify(menu));
    check('tour selector targets New Habit', menu.tour === 'New Habit', String(menu.tour));
    check('every id in the page is unique', menu.uniqueIds);
    if (process.env.SHOTS) await p.screenshot({ path: require('path').join(process.env.SHOTS, 'profit-menu.png') }).catch(() => {});

    // 7. Restore through the real button + file input: replaces everything, reloads only after the save resolved.
    const imported = { groups: [{ id: 'g9', name: 'Imported', color: '#000' }], habits: [{ id: 'h9', groupId: 'g9', name: 'Imported Habit', type: 'check', target: 1 }], logs: { 'h9_2026-12-01': { val: '1' } } };
    const nav = p.waitForEvent('framenavigated', { timeout: 8000 }).then(() => true, () => false);
    const [chooser] = await Promise.all([p.waitForEvent('filechooser', { timeout: 5000 }), p.click('#btnRestore')]);
    await chooser.setFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(imported)) });
    check('import reloads the page', await nav);
    await waitFor(async () => (await appState(p))?.habits?.[0]?.id === 'h9');
    const afterImport = await nativeDoc(p);
    check('import is stored before the reload', afterImport.data.habits[0].id === 'h9' && afterImport.data.groups[0].id === 'g9', JSON.stringify(afterImport.data).slice(0, 200));
    check('imported data shown after reload', (await appState(p))?.habits?.[0]?.name === 'Imported Habit');

    // 8. profit.refresh from the host reloads what the assistant wrote.
    await p.evaluate(async () => {
      const nk = await window.NativeKit.ready();
      const s = window.NKShardedStore.createStore({ fs: window.ProFitStorage.nativeFs(nk), dir: 'profit/store', shardBy: { logs: 'month' } });
      const d = (await s.load()).data; d.logs['h9_2026-12-02'] = { val: '1', note: 'by assistant', ts: 2 }; await s.commit(d);
      window.__deliver({ v: 1, id: 'm1', from: 'nativekit:host', to: 'com.akib.profit', topic: 'profit.refresh', payload: {}, expectsReply: false });
    });
    const refreshed = await waitFor(async () => (await appState(p))?.logs?.['h9_2026-12-02']?.note === 'by assistant');
    check('profit.refresh reloads the data', !!refreshed);

    // 9. Analytics request is answered with apps.reply.
    await p.evaluate(() => window.__deliver({ v: 1, id: 'q1', from: 'nativekit:host', to: 'com.akib.profit', topic: 'agent.tool.profit.analytics', payload: { tool: 'profit.analytics', input: { timeframe: 'W' } }, expectsReply: true }));
    const reply = await waitFor(() => p.evaluate(() => window.__replies.find((r) => r.id === 'q1')));
    check('analytics request answered', !!reply && reply.payload.timeframeDays === 7 && reply.payload.habits[0].id === 'h9', JSON.stringify(reply));

    // 10. Large history (> one 1.75 MiB write) saves without loss.
    const big = await p.evaluate(async () => {
      const logs = {};
      for (let i = 0; i < 900; i++) { const d = new Date(Date.UTC(2024, 0, 1) + i * 86400000).toISOString().slice(0, 10); logs[`h9_${d}`] = { val: '1', note: 'n'.repeat(2500), ts: i }; }
      app.logs = logs;
      const ok = await save();
      return { ok, bytes: JSON.stringify(app).length };
    });
    const bigDoc = await nativeDoc(p);
    check('large history saved without loss', big.ok === true && big.bytes > 1835008 && Object.keys(bigDoc.data.logs).length === 900, JSON.stringify(big));

    // 11. In-app backup (native sandbox) of the large history, in parts under the 1.75 MiB
    // filesystem limit, then restored from the menu through the app's own confirm dialog.
    await p.evaluate(() => { document.querySelectorAll('a[download]').forEach((a) => a.remove()); });
    await p.evaluate(() => exportData());
    const parts = await waitFor(async () => { const f = (await nativeFiles(p)).filter((n) => n.startsWith('profit/backups/')); return f.length ? f : null; });
    check('in-app backup saved in parts under the write limit', !!parts && parts.length >= 2 && parts.every((n) => /profit_backup_[\d_-]+_p\d+of\d+\.json$/.test(n)), JSON.stringify(parts));
    await p.evaluate(() => { app.habits[0].name = 'Changed after backup'; return save(); });
    await p.evaluate(() => openMenu());
    await waitFor(() => p.evaluate(() => document.getElementById('btnRestoreApp').style.display !== 'none'));
    check('Restore Last In-App Backup button shown', await p.evaluate(() => document.getElementById('btnRestoreApp').style.display !== 'none'));
    await p.click('#btnRestoreApp');
    await p.waitForSelector('#modalAlert.open #confYesBtn', { timeout: 5000 });
    check('restore asks with the app dialog', (await p.textContent('#confYesBtn')).trim() === 'Restore');
    // Reading the backup parts and re-saving the large history can take a while on a
    // slow runner; the reload is only scheduled after that save resolves.
    const nav2 = p.waitForEvent('framenavigated', { timeout: 30000 }).then(() => true, () => false);
    await p.click('#confYesBtn');
    check('in-app restore reloads the page', await nav2, await p.evaluate(() => document.getElementById('modalAlert')?.className + ' :: ' + document.getElementById('modalAlert')?.innerText?.slice(0, 200)).catch((e) => String(e)));
    const restored = await waitFor(async () => { const st = await appState(p); return st && st.habits && st.habits[0] && st.habits[0].name === 'Imported Habit' && Object.keys(st.logs).length === 900 ? st : null; }, 8000);
    check('in-app restore brings back the backed-up data', !!restored);

    // 12. Analytics numbers match the app's own rules (check habit, every day, target 1).
    const stats = await p.evaluate(() => {
      const t = new Date(); const d = (n) => { const x = new Date(t); x.setDate(x.getDate() - n); return iso(x); };
      app.habits = [{ id: 'ha', groupId: app.groups[0].id, name: 'A', type: 'check', target: 1, minTarget: 0, freq: { weekDays: [0,1,2,3,4,5,6], monthDays: [] }, growth: { enabled: false, freq: 7, step: 1, unit: 'val' } }];
      app.logs = {};
      app.logs['ha_' + d(6)] = { val: 1 }; app.logs['ha_' + d(5)] = { val: 1 }; app.logs['ha_' + d(4)] = { val: 0 };
      app.logs['ha_' + d(3)] = { val: 1 }; app.logs['ha_' + d(2)] = { val: 'skip' }; app.logs['ha_' + d(1)] = { val: '1' };
      return agentAnalytics({ timeframe: 'W' }).habits[0];
    });
    check('analytics: success/fail/skip counted like the app', stats.successDays === 4 && stats.failedDays === 1 && stats.skippedDays === 1, JSON.stringify(stats));
    check('analytics: streak skips skipped days, today pending does not break it', stats.currentStreak === 2 && stats.bestStreak === 2, JSON.stringify(stats));
    check('analytics: success rate', stats.successRate === 80, JSON.stringify(stats));

    // 13. showAlert's Got it closes the alert.
    await p.evaluate(() => showAlert('T', 'M'));
    await p.click('#modalAlert button.btn-primary');
    check('alert Got it closes the alert', !(await p.evaluate(() => document.getElementById('modalAlert').classList.contains('open'))));

    check('no page errors', errors.length === 0, errors.join(' | '));
  } catch (e) {
    check('suite ran', false, String(e && e.stack || e));
  } finally {
    await browser.close();
    server.close();
  }
  results.forEach((line) => console.log(line));
  const failed = results.filter((line) => line.startsWith('FAIL')).length;
  console.log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
