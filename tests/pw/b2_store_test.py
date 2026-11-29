"""Playwright tests for www/browser-store.js: plain-browser fallback and native (mocked plugin) path incl. migration + deletion calls."""
import json, subprocess, time, sys
from playwright.sync_api import sync_playwright

srv = subprocess.Popen([sys.executable, "-m", "http.server", "8199", "--directory", "www"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
URL = "http://localhost:8199/browser.html"
MOCK = """
(() => {
  const st = JSON.parse(sessionStorage.getItem('__native') || '{"kv":{},"tables":{"searches":[],"recents":[],"folders":[],"bookmarks":[],"downloads":[],"tabs":[]}}');
  const calls = JSON.parse(sessionStorage.getItem('__calls') || '[]');
  const save = () => { sessionStorage.setItem('__native', JSON.stringify(st)); sessionStorage.setItem('__calls', JSON.stringify(calls)); };
  const log = (n, a) => { calls.push([n, a]); save(); };
  const pk = { searches: 'q', recents: 'url', folders: 'id', bookmarks: 'id', downloads: 'id', tabs: 'id' };
  window.Capacitor = { isNativePlatform: () => true, Plugins: { NativeKitBrowserData: {
    hydrate: async () => ({ kv: st.kv, tables: st.tables }),
    kvSet: async (a) => { st.kv[a.key] = a.value; save(); },
    kvRemove: async (a) => { delete st.kv[a.key]; save(); return { deleted: 1 }; },
    syncTable: async (a) => { log('syncTable:' + a.table, a.rows.length); st.tables[a.table] = a.rows.filter(r => r[pk[a.table]] && !r.priv); save(); return {}; },
    clearHistory: async () => { log('clearHistory', 0); st.tables.searches = []; st.tables.recents = []; save(); return { deleted: 1 }; },
    clearBrowsingData: async (a) => { log('clearBrowsingData', a); st.tables.searches = []; st.tables.recents = []; save(); return { browserProcessCleared: true, historyRows: 2 }; },
    deleteDownloads: async (a) => { log('deleteDownloads', a.items); st.tables.downloads = st.tables.downloads.filter(d => !a.items.some(i => i.id === d.id)); save(); return { deleted: a.items.length, filesRemoved: a.items.length, survivors: [] }; },
    saveFile: async (a) => { log('saveFile', a.name); return { path: '/data/dl/' + a.name }; },
    haptic: async (a) => { log('haptic', a.kind); }, share: async () => log('share', 1), clipboardWrite: async (a) => log('clip', a.text), clipboardRead: async () => ({ text: '' }),
    openDownload: async () => log('open', 1), startDownload: async () => ({ dmId: 1 }), downloadStatus: async () => ({ items: [] }),
  } } };
})();
"""
fails = []
def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    if not cond: fails.append(name)

try:
    with sync_playwright() as p:
        b = p.chromium.launch()
        # ---- plain browser fallback ----
        ctx = b.new_context(viewport={"width": 390, "height": 800}); pg = ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.goto(URL); pg.wait_for_function("window.B2S && document.querySelector('#b2-root, body')")
        check("fallback: B2S.native is false", pg.evaluate("B2S.native") is False)
        pg.evaluate("B2S.setItem('b2.test','1'); B2S.setItem('myapp.browser.searches.v1', JSON.stringify(['cats']))")
        check("fallback: localStorage used", pg.evaluate("localStorage.getItem('b2.test')") == "1")
        pg.evaluate("B2S.removeItem('b2.test')")
        check("fallback: removeItem works", pg.evaluate("localStorage.getItem('b2.test')") is None)
        check("fallback: haptic is a silent no-op", pg.evaluate("B2S.haptic('tick'), true"))
        check("fallback: no page errors", not errs)
        ctx.close()

        # ---- native (mock plugin) with migration ----
        ctx = b.new_context(viewport={"width": 390, "height": 800}); pg = ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.add_init_script("""
          if (!sessionStorage.getItem('__seeded')) { sessionStorage.setItem('__seeded','1');
            localStorage.setItem('myapp.browser.searches.v1', JSON.stringify(['old search','second']));
            localStorage.setItem('myapp.browser.recents.v1', JSON.stringify([{url:'https://example.com',title:'Example',ts:1}]));
            localStorage.setItem('b2.bookmarks.v1', JSON.stringify({items:[{id:'b1',title:'Ex',url:'https://example.com',folder:null,dial:true}],folders:[{id:'f1',name:'Work'}]}));
            localStorage.setItem('b2.downloads.v1', JSON.stringify([{id:'d1',name:'a.txt',url:'https://x/a.txt',size:1,got:1,status:'done',mime:'text/plain',time:1,path:'/data/dl/a.txt',dmId:7}]));
          }""")
        pg.add_init_script(MOCK)
        pg.goto(URL); pg.wait_for_function("window.B2S && B2S.native"); pg.evaluate("B2S.ready"); pg.wait_for_timeout(800)
        native = lambda: pg.evaluate("JSON.parse(sessionStorage.getItem('__native'))")
        n = native()
        check("migration: searches moved to native table", [r["q"] for r in n["tables"]["searches"]] == ["old search", "second"])
        check("migration: recents moved", len(n["tables"]["recents"]) == 1)
        check("migration: bookmarks + folders moved", len(n["tables"]["bookmarks"]) == 1 and len(n["tables"]["folders"]) == 1)
        check("migration: downloads moved", len(n["tables"]["downloads"]) == 1)
        check("migration: old localStorage copies deleted", pg.evaluate("[...Array(localStorage.length).keys()].map(i=>localStorage.key(i)).filter(k=>k.startsWith('myapp.browser.')||k.startsWith('b2.')).length") == 0)
        check("migration flag stored natively", n["kv"].get("b2.migrated.v1") == "1")
        check("reads come from native copy", json.loads(pg.evaluate("B2S.getItem('myapp.browser.searches.v1')")) == ["old search", "second"])
        # write + private tab never persisted
        pg.evaluate("B2S.setItem('b2.tabs.v2', JSON.stringify({tabs:[{id:'t1',title:'a',url:'https://a.com',priv:false},{id:'t2',title:'secret',url:'https://s.com',priv:true}],activeId:'t1',view:'grid'}))")
        pg.evaluate("B2S.flush()"); pg.wait_for_timeout(300)
        check("private tab not sent to native", [t["id"] for t in native()["tables"]["tabs"]] == ["t1"])
        # remove -> SQL delete via sync with empty rows
        pg.evaluate("B2S.setItem('myapp.browser.searches.v1', '[]')"); pg.evaluate("B2S.flush()"); pg.wait_for_timeout(300)
        check("clearing searches empties native table", native()["tables"]["searches"] == [])
        # reload: data comes back from native, not localStorage
        pg.reload(); pg.wait_for_function("window.B2S && B2S.native"); pg.evaluate("B2S.ready"); pg.wait_for_timeout(500)
        check("after reload bookmarks hydrate from native", "Work" in (pg.evaluate("B2S.getItem('b2.bookmarks.v1')") or ""))
        # deletion paths through the real UI code
        calls = lambda: pg.evaluate("JSON.parse(sessionStorage.getItem('__calls'))")
        pg.evaluate("document.querySelector('#tSkip') && document.querySelector('#tSkip').click()")
        pg.evaluate("b2.openSettings('personal')"); pg.wait_for_timeout(400)
        pg.evaluate("document.querySelector('[data-act=clearBrowsing]').click()"); pg.wait_for_timeout(400)
        print(pg.evaluate("[...document.querySelectorAll('button')].filter(b=>b.offsetParent).map(b=>b.className+':'+b.textContent.trim().slice(0,20)).join(' | ')"))
        pg.evaluate("[...document.querySelectorAll('button')].filter(b=>b.offsetParent && /^Clear$/.test(b.textContent.trim()))[0].click()")
        pg.wait_for_timeout(800)
        names = [c[0] for c in calls()]
        check("UI Clear browsing data calls native clearBrowsingData", "clearBrowsingData" in names)
        check("history tables empty after clear", native()["tables"]["searches"] == [] and native()["tables"]["recents"] == [])
        check("bookmarks survive clear browsing data", len(native()["tables"]["bookmarks"]) == 1)
        pg.evaluate("b2.openDownloads()"); pg.wait_for_timeout(400)
        pg.evaluate("document.querySelector('#b2dl [data-del], #b2dl [data-act=del], #b2dl [aria-label=Delete]')?.click()")
        pg.wait_for_timeout(600)
        dn = [c for c in calls() if c[0] == "deleteDownloads"]
        if not dn:
            pg.evaluate("b2.dls().length")
            print(pg.evaluate("document.querySelector('#b2dl').innerHTML.slice(0,900)"))
        check("deleting a download calls native deleteDownloads with dmId+path", bool(dn) and dn[0][1][0].get("dmId") == 7 and dn[0][1][0].get("path") == "/data/dl/a.txt")
        check("download row removed from native table", native()["tables"]["downloads"] == [])
        check("no page errors (native mode)", not errs)
        print("page errors:", errs)
        ctx.close(); b.close()
finally:
    srv.terminate()
print("FAILED:" if fails else "ALL PASSED", fails)
sys.exit(1 if fails else 0)
