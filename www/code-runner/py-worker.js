/*
 * Code Runner Python worker: Pyodide (CPython on WebAssembly) in its own worker.
 *
 * Shares the workspace with the JS side: the host sends the file tree on init and
 * every later change; after each run this worker diffs /home/user and /tmp and
 * sends back what Python wrote. Pyodide's core, stdlib and every wheel go through
 * an IndexedDB cache, so after the first download Python and installed packages
 * work offline.
 *
 * Host -> worker: init { files, cwd, indexURL } | fs { change } | run { id, path, argv, cwd }
 *                 exec { id, code, cwd } | repl { id, line } | pip { id, args } | complete
 * Worker -> host: ready | progress | stdout | stderr | fs | image | exit
 */
/* eslint-disable no-restricted-globals */
const SHARED_ROOTS = ['/home/user', '/tmp'];
const PIP_STATE = '/home/user/.config/code-runner/pip-packages.txt';
const DB_NAME = 'nk-code-runner';

let pyodide = null;
let runId = null;
let snapshot = new Map(); // path -> mtime|size, for diffing what Python wrote
const post = (msg, transfer) => self.postMessage(msg, transfer || []);
const out = (data) => post({ type: 'stdout', data });
const err = (data) => post({ type: 'stderr', data });

/* ---------- IndexedDB cache (same DB as idb.js; classic workers cannot import ESM) ---------- */
let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'path' });
      if (!d.objectStoreNames.contains('cache')) d.createObjectStore('cache', { keyPath: 'url' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}
async function cacheGet(url) {
  const d = await db();
  return new Promise((resolve) => {
    const r = d.transaction('cache', 'readonly').objectStore('cache').get(url);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => resolve(undefined);
  });
}
async function cachePut(rec) {
  const d = await db();
  return new Promise((resolve) => {
    const tx = d.transaction('cache', 'readwrite');
    tx.objectStore('cache').put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}
const realFetch = self.fetch.bind(self);
function typeFor(url, fallback) {
  const ext = url.split('?')[0].split('.').pop().toLowerCase();
  return { wasm: 'application/wasm', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', whl: 'application/zip', zip: 'application/zip' }[ext] || fallback || 'application/octet-stream';
}
function cacheable(url) {
  return /^https:\/\/(cdn\.jsdelivr\.net|files\.pythonhosted\.org)\//.test(url) && !/\/simple\/|\/pypi\//.test(url);
}
async function cachedFetch(input, init) {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  if (!cacheable(url) || (init && init.method && init.method !== 'GET')) return realFetch(input, init);
  try {
    const hit = await cacheGet(url);
    if (hit && hit.data) return new Response(hit.data, { status: 200, headers: { 'content-type': hit.type } });
  } catch { /* fall through */ }
  const name = url.split('/').pop().split('?')[0];
  post({ type: 'progress', data: `downloading ${name}` });
  const res = await realFetch(input, init);
  if (!res.ok) return res;
  const data = await res.arrayBuffer();
  const type = typeFor(url, res.headers.get('content-type'));
  cachePut({ url, type, data: data.slice(0), at: Date.now() }).catch(() => {});
  return new Response(data, { status: 200, headers: { 'content-type': type } });
}
self.fetch = cachedFetch;

async function importCachedScript(url) {
  const res = await cachedFetch(url);
  if (!res.ok) throw new Error(`Could not download ${url} (HTTP ${res.status})`);
  const blob = new Blob([await res.arrayBuffer()], { type: 'text/javascript' });
  const blobUrl = URL.createObjectURL(blob);
  try { importScripts(blobUrl); } finally { URL.revokeObjectURL(blobUrl); }
}

/* ---------- filesystem bridge ---------- */
function ensureDir(FS, p) {
  const parts = p.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += `/${part}`;
    try { FS.mkdir(cur); } catch { /* exists */ }
  }
}
function applyChange(change) {
  const FS = pyodide.FS;
  try {
    if (change.op === 'write') {
      ensureDir(FS, change.path.slice(0, change.path.lastIndexOf('/')) || '/');
      FS.writeFile(change.path, change.data);
      snapshot.set(change.path, stamp(FS, change.path));
    } else if (change.op === 'mkdir') {
      ensureDir(FS, change.path);
    } else if (change.op === 'rm') {
      rmrf(FS, change.path);
      for (const key of [...snapshot.keys()]) if (key === change.path || key.startsWith(`${change.path}/`)) snapshot.delete(key);
    }
  } catch (e) { err(`[fs sync] ${change.path}: ${e.message}\n`); }
}
function rmrf(FS, p) {
  let st;
  try { st = FS.stat(p); } catch { return; }
  if (FS.isDir(st.mode)) {
    for (const name of FS.readdir(p)) if (name !== '.' && name !== '..') rmrf(FS, `${p}/${name}`);
    FS.rmdir(p);
  } else FS.unlink(p);
}
function stamp(FS, p) {
  const st = FS.stat(p);
  return `${st.mtime instanceof Date ? st.mtime.getTime() : st.mtime}|${st.size}`;
}
function walk(FS, root, visit) {
  let names;
  try { names = FS.readdir(root); } catch { return; }
  for (const name of names) {
    if (name === '.' || name === '..' || name === '__pycache__') continue;
    const p = `${root}/${name}`;
    let st;
    try { st = FS.stat(p); } catch { continue; }
    if (FS.isDir(st.mode)) { visit(p, true, st); walk(FS, p, visit); } else visit(p, false, st);
  }
}
/** Sends every file and folder Python created, changed or removed since the last sync. */
function syncBack() {
  const FS = pyodide.FS;
  const seen = new Set();
  for (const root of SHARED_ROOTS) {
    walk(FS, root, (p, isDir, st) => {
      seen.add(p);
      const s = isDir ? 'dir' : `${st.mtime instanceof Date ? st.mtime.getTime() : st.mtime}|${st.size}`;
      if (snapshot.get(p) === s) return;
      snapshot.set(p, s);
      if (isDir) post({ type: 'fs', change: { op: 'mkdir', path: p, mtime: Date.now() } });
      else {
        const data = FS.readFile(p);
        post({ type: 'fs', change: { op: 'write', path: p, data, mtime: Date.now() } }, [data.buffer]);
      }
    });
  }
  for (const p of [...snapshot.keys()]) {
    if (!seen.has(p) && SHARED_ROOTS.some((r) => p.startsWith(`${r}/`))) {
      snapshot.delete(p);
      post({ type: 'fs', change: { op: 'rm', path: p } });
    }
  }
}

/* ---------- Python-side helpers ---------- */
const PY_SETUP = `
import sys, os, io, base64, builtins, codeop, traceback
os.environ.setdefault("MPLBACKEND", "AGG")
os.environ.setdefault("HOME", "/home/user")
_nk_plot_counter = [0]

def _nk_patch_matplotlib():
    try:
        import matplotlib
    except Exception:
        return
    if getattr(matplotlib, "_nk_patched", False):
        return
    matplotlib.use("AGG")
    import matplotlib.pyplot as plt
    def _show(*args, **kwargs):
        import js_bridge
        for num in plt.get_fignums():
            fig = plt.figure(num)
            buf = io.BytesIO()
            fig.savefig(buf, format="png", dpi=110, bbox_inches="tight")
            _nk_plot_counter[0] += 1
            path = "/home/user/.plots/plot-%d.png" % _nk_plot_counter[0]
            os.makedirs("/home/user/.plots", exist_ok=True)
            with open(path, "wb") as f:
                f.write(buf.getvalue())
            js_bridge.show_image(path, base64.b64encode(buf.getvalue()).decode())
        plt.close("all")
    plt.show = _show
    matplotlib._nk_patched = True

def _nk_input(prompt=""):
    raise RuntimeError("input() is not available in the in-app Python (no interactive stdin). Pass values as arguments or files.")
builtins.input = _nk_input

_nk_repl_ns = {"__name__": "__main__"}
_nk_buffer = []

def _nk_repl_line(line):
    """Returns 'more' when the statement is incomplete, else runs it."""
    _nk_buffer.append(line)
    source = "\\n".join(_nk_buffer)
    try:
        code = codeop.compile_command(source, "<stdin>", "single")
    except (SyntaxError, OverflowError, ValueError):
        _nk_buffer.clear()
        traceback.print_exc(limit=0)
        return "done"
    if code is None:
        return "more"
    _nk_buffer.clear()
    try:
        exec(code, _nk_repl_ns)
    except SystemExit:
        pass
    except BaseException:
        _nk_print_exc()
    return "done"

def _nk_print_exc():
    etype, value, tb = sys.exc_info()
    lines = traceback.format_exception(etype, value, tb)
    lines = [l for l in lines if "/lib/python" not in l or "site-packages" in l]
    sys.stderr.write("".join(lines))

def _nk_run_file(path, argv):
    import runpy
    sys.argv = [path] + list(argv)
    d = os.path.dirname(path)
    if d not in sys.path:
        sys.path.insert(0, d)
    try:
        runpy.run_path(path, run_name="__main__")
        return 0
    except SystemExit as e:
        code = e.code
        if code is None:
            return 0
        if isinstance(code, int):
            return code
        sys.stderr.write(str(code) + "\\n")
        return 1
    except BaseException:
        _nk_print_exc()
        return 1

def _nk_run_code(source):
    ns = {"__name__": "__main__"}
    try:
        exec(compile(source, "<string>", "exec"), ns)
        return 0
    except SystemExit as e:
        return e.code if isinstance(e.code, int) else 0
    except BaseException:
        _nk_print_exc()
        return 1
`;

async function boot(msg) {
  const indexURL = msg.indexURL;
  post({ type: 'progress', data: 'loading Python runtime' });
  await importCachedScript(`${indexURL}pyodide.js`);
  await importCachedScript(`${indexURL}pyodide.asm.js`);
  pyodide = await self.loadPyodide({
    indexURL,
    stdout: (line) => out(`${line}\n`),
    stderr: (line) => err(`${line}\n`),
    env: { HOME: '/home/user', MPLBACKEND: 'AGG' },
  });
  pyodide.setStdout({ batched: (s) => out(`${s}\n`) });
  pyodide.setStderr({ batched: (s) => err(`${s}\n`) });
  pyodide.registerJsModule('js_bridge', {
    show_image: (path, b64) => post({ type: 'image', path, dataUrl: `data:image/png;base64,${b64}` }),
    show_html: (path) => post({ type: 'show_html', path }),
  });
  const FS = pyodide.FS;
  for (const root of SHARED_ROOTS) ensureDir(FS, root);
  for (const f of msg.files || []) {
    if (!SHARED_ROOTS.some((r) => f.path === r || f.path.startsWith(`${r}/`))) continue;
    if (f.kind === 'dir') ensureDir(FS, f.path);
    else applyChange({ op: 'write', path: f.path, data: f.data });
  }
  walk(FS, '/home/user', (p, isDir, st) => snapshot.set(p, isDir ? 'dir' : `${st.mtime instanceof Date ? st.mtime.getTime() : st.mtime}|${st.size}`));
  walk(FS, '/tmp', (p, isDir, st) => snapshot.set(p, isDir ? 'dir' : `${st.mtime instanceof Date ? st.mtime.getTime() : st.mtime}|${st.size}`));
  try { FS.chdir(msg.cwd || '/home/user'); } catch { FS.chdir('/home/user'); }
  await pyodide.runPythonAsync(PY_SETUP);
  await pyodide.loadPackage('micropip', { messageCallback: () => {}, errorCallback: (m) => err(`${m}\n`) });
  // Reinstall what the user pip-installed before (served from the offline cache).
  try {
    const saved = new TextDecoder().decode(FS.readFile(PIP_STATE)).split('\n').map((s) => s.trim()).filter(Boolean);
    if (saved.length) {
      post({ type: 'progress', data: `restoring ${saved.length} pip package(s)` });
      const micropip = pyodide.pyimport('micropip');
      await micropip.install(saved);
    }
  } catch { /* nothing saved yet */ }
  post({ type: 'ready', version: pyodide.version });
}

function patchPlots(src) {
  if (/matplotlib|pandas|seaborn/.test(src)) {
    try { pyodide.runPython('_nk_patch_matplotlib()'); } catch (e) { err(`[plots] ${e.message}\n`); }
  }
}

async function autoload(code) {
  try {
    await pyodide.loadPackagesFromImports(code, {
      messageCallback: (m) => { if (/Loading|Loaded/.test(m)) post({ type: 'progress', data: m }); },
      errorCallback: (m) => err(`${m}\n`),
    });
  } catch (e) { err(`[autoload] ${e.message}\n`); }
}

function chdir(cwd) {
  if (!cwd) return;
  try { pyodide.FS.chdir(cwd); } catch { /* keep */ }
  pyodide.runPython(`import os\ntry:\n    os.chdir(${JSON.stringify(cwd)})\nexcept Exception:\n    pass`);
}

async function pip(args) {
  const micropip = pyodide.pyimport('micropip');
  const [sub, ...rest] = args;
  const pkgs = rest.filter((a) => !a.startsWith('-'));
  if (sub === 'install') {
    if (!pkgs.length) { err('Usage: pip install <package> [...]\n'); return 1; }
    out(`Collecting ${pkgs.join(', ')}\n`);
    try {
      await micropip.install(pkgs, { keep_going: true });
    } catch (e) {
      err(`${String(e.message || e).split('\n').slice(-3).join('\n')}\n`);
      err('Only pure-Python wheels and packages built for Pyodide can be installed (packages with C extensions that Pyodide does not ship will not work).\n');
      return 1;
    }
    let saved = [];
    try { saved = new TextDecoder().decode(pyodide.FS.readFile(PIP_STATE)).split('\n').filter(Boolean); } catch { /* none */ }
    const next = [...new Set([...saved, ...pkgs])];
    ensureDir(pyodide.FS, PIP_STATE.slice(0, PIP_STATE.lastIndexOf('/')));
    pyodide.FS.writeFile(PIP_STATE, `${next.join('\n')}\n`);
    out(`Successfully installed ${pkgs.join(' ')}\n`);
    return 0;
  }
  if (sub === 'list' || sub === 'freeze') {
    const listing = micropip.list().toJs({ dict_converter: Object.fromEntries });
    const rows = Object.values(listing).map((p) => (sub === 'freeze' ? `${p.name}==${p.version}` : `${p.name.padEnd(28)} ${p.version}`)).sort();
    out(`${rows.join('\n')}\n`);
    return 0;
  }
  if (sub === 'uninstall') {
    try { micropip.uninstall(pkgs); out(`Uninstalled ${pkgs.join(' ')}\n`); return 0; } catch (e) { err(`${e.message}\n`); return 1; }
  }
  if (sub === 'show') {
    const listing = micropip.list().toJs({ dict_converter: Object.fromEntries });
    for (const name of pkgs) {
      const p = listing[name];
      out(p ? `Name: ${p.name}\nVersion: ${p.version}\nSource: ${p.source}\n` : `WARNING: Package(s) not found: ${name}\n`);
    }
    return 0;
  }
  err('Supported: pip install | uninstall | list | freeze | show\n');
  return 1;
}

let queue = Promise.resolve();
self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type === 'fs') { if (pyodide) applyChange(msg.change); else pendingChanges.push(msg.change); return; }
  queue = queue.then(() => handle(msg)).catch((e) => { err(`${e && e.stack ? e.stack : e}\n`); post({ type: 'exit', id: msg.id, code: 1 }); });
};
const pendingChanges = [];

async function handle(msg) {
  runId = msg.id;
  if (msg.type === 'init') {
    try {
      await boot(msg);
      for (const c of pendingChanges.splice(0)) applyChange(c);
    } catch (e) {
      post({ type: 'fatal', data: `Python failed to start: ${e && e.message ? e.message : e}` });
    }
    return;
  }
  if (!pyodide) { post({ type: 'exit', id: msg.id, code: 1 }); return; }
  let code = 0;
  let value;
  try {
    if (msg.type === 'run') {
      chdir(msg.cwd);
      const src = new TextDecoder().decode(pyodide.FS.readFile(msg.path));
      await autoload(src);
      patchPlots(src);
      code = await pyodide.runPythonAsync(`_nk_run_file(${JSON.stringify(msg.path)}, ${JSON.stringify(msg.argv || [])})`);
    } else if (msg.type === 'exec') {
      chdir(msg.cwd);
      await autoload(msg.code);
      patchPlots(msg.code);
      pyodide.globals.set('_nk_src', msg.code);
      code = await pyodide.runPythonAsync('_nk_run_code(_nk_src)');
    } else if (msg.type === 'repl') {
      if (msg.cwd) chdir(msg.cwd);
      await autoload(msg.line);
      patchPlots(msg.line);
      pyodide.globals.set('_nk_line', msg.line);
      value = await pyodide.runPythonAsync('_nk_repl_line(_nk_line)');
    } else if (msg.type === 'pip') {
      code = await pip(msg.args || []);
    }
  } catch (e) {
    err(`${e && e.message ? e.message : e}\n`);
    code = 1;
  }
  try { pyodide.runPython('import sys; sys.stdout.flush(); sys.stderr.flush()'); } catch { /* ignore */ }
  syncBack();
  post({ type: 'exit', id: msg.id, code: typeof code === 'number' ? code : 0, value });
}
