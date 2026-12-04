/*
 * Code Runner host runtime (runs on the page, not in a worker).
 *
 *  - Owns the workspace filesystem (MemFS mirrored to IndexedDB, survives restarts).
 *  - Starts a fresh JS worker per `node` run (kill = terminate the worker).
 *  - Keeps one Pyodide worker alive for Python (kill = terminate, it reboots on next use).
 *  - Implements the shell: ls, cd, cat, node, python, npm, pip, git clone, curl, open...
 *
 * Everything that runs streams through `runtime.on('output', ...)`, which is how the
 * terminal shows the user what the agent is doing, live.
 */
import { MemFS, encoder, decoder } from './memfs.js';
import * as idb from './idb.js';
import { npmInstall, findBin } from './npm.js';

const HOME = '/home/user';
const PYODIDE_VERSION = '0.29.5';
export const PYODIDE_INDEX_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_CAPTURE = 200_000;

const moduleBase = new URL('./', import.meta.url);

function normalize(p) {
  const out = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop(); else out.push(seg);
  }
  return `/${out.join('/')}`;
}

function humanSize(n) {
  if (n < 1024) return `${n}`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / 1024 / 1024).toFixed(1)}M`;
}

function shellSplit(line) {
  // Tokens with quotes, plus operators ; && || | > >> 2> &> as separate tokens.
  const tokens = [];
  let cur = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) { quote = null; continue; }
      if (c === '\\' && quote === '"' && i + 1 < line.length && '"\\$`'.includes(line[i + 1])) { cur += line[++i]; continue; }
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; hasToken = true; continue; }
    if (c === '\\' && i + 1 < line.length) { cur += line[++i]; hasToken = true; continue; }
    if (/\s/.test(c)) { if (hasToken || cur) { tokens.push(cur); cur = ''; hasToken = false; } continue; }
    const two = line.slice(i, i + 2);
    if (['&&', '||', '>>', '2>', '&>'].includes(two)) {
      if (hasToken || cur) { tokens.push(cur); cur = ''; hasToken = false; }
      tokens.push({ op: two }); i++; continue;
    }
    if (c === ';' || c === '|' || c === '>' || c === '<') {
      if (hasToken || cur) { tokens.push(cur); cur = ''; hasToken = false; }
      tokens.push({ op: c }); continue;
    }
    if (c === '#' && !cur && !hasToken) break;
    cur += c; hasToken = true;
  }
  if (quote) throw new Error('unterminated quote');
  if (hasToken || cur) tokens.push(cur);
  return tokens;
}

function globToRegex(glob) {
  return new RegExp(`^${glob.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\[!/g, '[^')}$`);
}

export class CodeRunner {
  constructor() {
    this.mem = new MemFS();
    this.cwd = HOME;
    this.env = { HOME, USER: 'user', PATH: '/usr/local/bin:/usr/bin:/bin', SHELL: '/bin/sh', TERM: 'xterm-256color', LANG: 'en_US.UTF-8' };
    this.history = [];
    this.listeners = new Map();
    this.pending = new Map(); // path -> change, waiting for the IDB flush
    this.flushTimer = null;
    this.jobs = new Map();    // jobId -> { kill, label, startedAt, source }
    this.nextJob = 1;
    this.py = null;           // { worker, ready: Promise, queue }
    this.pyReq = 0;
    this.ready = this.load();
    this.mem.onChange = (change) => this.onLocalChange(change);
  }

  /* ---------- events ---------- */
  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.listeners.get(event).delete(fn);
  }
  emit(event, payload) {
    for (const fn of this.listeners.get(event) || []) {
      try { fn(payload); } catch (e) { console.error('[code-runner] listener', e); }
    }
  }

  /* ---------- filesystem persistence ---------- */
  async load() {
    let records = [];
    try { records = await idb.getAll('files'); } catch (e) { console.warn('[code-runner] IndexedDB unavailable, files will not persist', e); }
    records.sort((a, b) => a.path.length - b.path.length);
    for (const r of records) {
      if (r.kind === 'dir') this.mem.mkdirp(r.path, r.mtime, true);
      else this.mem.writeFile(r.path, r.data instanceof Uint8Array ? r.data : new Uint8Array(r.data || []), r.mtime, true);
    }
    for (const dir of [HOME, '/tmp', `${HOME}/.config/code-runner`]) {
      if (!this.mem.isDir(dir)) this.mem.mkdirp(dir);
    }
    if (!this.mem.isFile(`${HOME}/README.md`)) {
      this.mem.writeFile(`${HOME}/README.md`, encoder.encode(WELCOME_README));
    }
    try {
      const saved = localStorage.getItem('nk-code-runner:cwd');
      if (saved && this.mem.isDir(saved)) this.cwd = saved;
    } catch { /* no storage */ }
  }

  onLocalChange(change) {
    this.queuePersist(change);
    if (this.py && this.py.worker && change.path && (change.path.startsWith(`${HOME}/`) || change.path.startsWith('/tmp/'))) {
      this.py.worker.postMessage({ type: 'fs', change });
    }
    this.emit('fs', change);
  }

  /** Change that came from a worker: apply locally (no echo back to that worker). */
  applyRemote(change, from) {
    this.mem.apply(change);
    this.queuePersist(change);
    if (from !== 'py' && this.py && this.py.worker) this.py.worker.postMessage({ type: 'fs', change });
    for (const job of this.jobs.values()) if (job.worker && job.worker !== from) job.worker.postMessage({ type: 'fs', change });
    this.emit('fs', change);
  }

  queuePersist(change) {
    if (change.op === 'rm') {
      // Removing a tree: drop every queued write under it, then delete its records.
      for (const key of [...this.pending.keys()]) if (key === change.path || key.startsWith(`${change.path}/`)) this.pending.delete(key);
      this.pending.set(`rm:${change.path}`, change);
    } else {
      this.pending.delete(`rm:${change.path}`);
      this.pending.set(change.path, change);
    }
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 250);
  }

  async flush() {
    this.flushTimer = null;
    const changes = [...this.pending.values()];
    this.pending.clear();
    if (!changes.length) return;
    const puts = []; const deletes = [];
    let all = null;
    for (const c of changes) {
      if (c.op === 'write') puts.push({ path: c.path, kind: 'file', data: c.data, mtime: c.mtime });
      else if (c.op === 'mkdir') puts.push({ path: c.path, kind: 'dir', mtime: c.mtime });
      else if (c.op === 'rm') {
        if (!all) { try { all = (await idb.getAll('files')).map((r) => r.path); } catch { all = []; } }
        for (const p of all) if (p === c.path || p.startsWith(`${c.path}/`)) deletes.push(p);
      }
    }
    try { await idb.batch('files', puts, deletes); } catch (e) { console.warn('[code-runner] persist failed', e); }
  }

  snapshotFiles(root = '/') {
    const files = [];
    const visit = (p) => {
      const n = this.mem.get(p);
      if (!n) return;
      if (n.kind === 'dir') {
        if (p !== '/') files.push({ path: p, kind: 'dir', mtime: n.mtime });
        for (const name of this.mem.list(p)) visit(p === '/' ? `/${name}` : `${p}/${name}`);
      } else files.push({ path: p, kind: 'file', data: n.data, mtime: n.mtime });
    };
    visit(root);
    return files;
  }

  resolve(p) {
    if (!p) return this.cwd;
    if (p === '~') return HOME;
    if (p.startsWith('~/')) p = HOME + p.slice(1);
    return normalize(p.startsWith('/') ? p : `${this.cwd}/${p}`);
  }

  setCwd(p) {
    this.cwd = p;
    try { localStorage.setItem('nk-code-runner:cwd', p); } catch { /* ignore */ }
    this.emit('cwd', p);
  }

  readText(p) {
    const abs = this.resolve(p);
    const n = this.mem.get(abs);
    if (!n) throw new Error(`${p}: No such file or directory`);
    if (n.kind === 'dir') throw new Error(`${p}: Is a directory`);
    return decoder.decode(n.data);
  }

  writeText(p, text) {
    const abs = this.resolve(p);
    this.mem.writeFile(abs, typeof text === 'string' ? encoder.encode(text) : text);
    return abs;
  }

  /* ---------- JS (one worker per run) ---------- */
  runNode({ path, code, argv = [], cwd = this.cwd, timeoutMs = DEFAULT_TIMEOUT_MS, io, signal, label, repl = false }) {
    const jobId = this.nextJob++;
    const worker = new Worker(new URL('./js-worker.js', moduleBase), { type: 'module', name: `node-${jobId}` });
    let settle;
    const done = new Promise((resolve) => { settle = resolve; });
    let finished = false;
    let timer = null;
    const job = {
      id: jobId, worker, label: label || (path ? `node ${path}` : 'node -e'), startedAt: Date.now(), source: io.source || 'user',
      kill: (reason = 'killed') => finish(137, reason),
      stdin: (data, end) => worker.postMessage({ type: 'stdin', data, end }),
      eval: null,
    };
    const finish = (code, reason) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (reason) io.stderr(`\n\x1b[31m[${reason}]\x1b[0m\n`);
      worker.terminate();
      this.jobs.delete(jobId);
      this.emit('jobs', this.listJobs());
      settle({ code, reason });
    };
    if (timeoutMs > 0) timer = setTimeout(() => finish(124, `timed out after ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
    if (signal) {
      if (signal.aborted) queueMicrotask(() => finish(130, 'cancelled'));
      else signal.addEventListener('abort', () => finish(130, 'cancelled'), { once: true });
    }
    let evalResolve = null;
    worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === 'stdout') io.stdout(msg.data);
      else if (msg.type === 'stderr') io.stderr(msg.data);
      else if (msg.type === 'fs') this.applyRemote(msg.change, worker);
      else if (msg.type === 'ready') {
        if (repl) settleReady();
        else worker.postMessage({ type: 'run', id: jobId, path, code, argv, cwd });
      } else if (msg.type === 'exit') {
        if (msg.keep && evalResolve) { const r = evalResolve; evalResolve = null; r(msg); return; }
        finish(typeof msg.code === 'number' ? msg.code : 0);
      }
    };
    worker.onerror = (event) => {
      event.preventDefault();
      io.stderr(`${event.message || 'worker error'}\n`);
      finish(1);
    };
    let settleReady;
    const readyP = new Promise((r) => { settleReady = r; });
    job.eval = async (src) => {
      await readyP;
      return new Promise((resolve) => { evalResolve = resolve; worker.postMessage({ type: 'eval', id: jobId, code: src, cwd: this.cwd }); });
    };
    worker.postMessage({ type: 'init', files: this.snapshotFiles(), cwd, env: this.env });
    this.jobs.set(jobId, job);
    this.emit('jobs', this.listJobs());
    return { job, done };
  }

  /* ---------- Python (one persistent Pyodide worker) ---------- */
  ensurePython(io) {
    if (this.py) return this.py.ready;
    const worker = new Worker(new URL('./py-worker.js', moduleBase), { name: 'python' });
    const py = { worker, waiters: new Map(), io: null, ready: null };
    this.py = py;
    py.ready = new Promise((resolve, reject) => {
      worker.onmessage = (event) => {
        const msg = event.data;
        const sink = py.io || io;
        if (msg.type === 'stdout') sink.stdout(msg.data);
        else if (msg.type === 'stderr') sink.stderr(msg.data);
        else if (msg.type === 'progress') sink.stderr(`\x1b[2m[python] ${msg.data}\x1b[0m\n`);
        else if (msg.type === 'fs') this.applyRemote(msg.change, 'py');
        else if (msg.type === 'image') { this.emit('image', msg); if (sink.image) sink.image(msg); }
        else if (msg.type === 'show_html') this.emit('show_html', { path: msg.path });
        else if (msg.type === 'ready') { py.version = msg.version; resolve(py); }
        else if (msg.type === 'fatal') { sink.stderr(`${msg.data}\n`); this.killPython(); reject(new Error(msg.data)); }
        else if (msg.type === 'exit') {
          const w = py.waiters.get(msg.id);
          if (w) { py.waiters.delete(msg.id); w(msg); }
        }
      };
      worker.onerror = (event) => { event.preventDefault(); reject(new Error(event.message || 'Python worker crashed')); this.killPython(); };
    });
    worker.postMessage({ type: 'init', files: this.snapshotFiles(HOME).concat(this.snapshotFiles('/tmp')), cwd: this.cwd, indexURL: PYODIDE_INDEX_URL });
    return py.ready;
  }

  killPython(reason) {
    if (!this.py) return;
    const py = this.py;
    this.py = null;
    py.worker.terminate();
    for (const w of py.waiters.values()) w({ code: 137, reason: reason || 'killed' });
    py.waiters.clear();
  }

  async python(request, { io, timeoutMs = DEFAULT_TIMEOUT_MS, signal, label }) {
    const startedAt = Date.now();
    let py;
    try { py = await this.ensurePython(io); } catch (e) { io.stderr(`${e.message}\n`); return { code: 1 }; }
    const id = ++this.pyReq;
    const jobId = this.nextJob++;
    py.io = io;
    return new Promise((resolve) => {
      let timer = null;
      const end = (msg) => {
        clearTimeout(timer);
        this.jobs.delete(jobId);
        this.emit('jobs', this.listJobs());
        if (py.io === io) py.io = null;
        resolve({ code: typeof msg.code === 'number' ? msg.code : 0, value: msg.value, reason: msg.reason });
      };
      const kill = (reason) => {
        io.stderr(`\n\x1b[31m[${reason}] Python was restarted; variables from earlier runs are gone.\x1b[0m\n`);
        this.killPython(reason);
        end({ code: reason === 'cancelled' ? 130 : (reason.startsWith('timed out') ? 124 : 137), reason });
      };
      py.waiters.set(id, end);
      this.jobs.set(jobId, { id: jobId, label: label || 'python', startedAt, source: io.source || 'user', kill: (r = 'killed') => kill(r) });
      this.emit('jobs', this.listJobs());
      if (timeoutMs > 0) timer = setTimeout(() => kill(`timed out after ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
      if (signal) {
        if (signal.aborted) { kill('cancelled'); return; }
        signal.addEventListener('abort', () => kill('cancelled'), { once: true });
      }
      py.worker.postMessage({ ...request, id });
    });
  }

  listJobs() {
    return [...this.jobs.values()].map((j) => ({ id: j.id, label: j.label, source: j.source, seconds: Math.round((Date.now() - j.startedAt) / 1000) }));
  }

  killAll(reason = 'killed') {
    for (const job of [...this.jobs.values()]) job.kill(reason);
  }

  /* ---------- shell ---------- */

  /**
   * Runs one command line. `io.stdout/stderr` receive output as it streams.
   * Returns { code }. Supports ; && || | > >> 2> and simple $VAR expansion.
   */
  async exec(line, io, opts = {}) {
    await this.ready;
    const trimmed = String(line || '').trim();
    if (!trimmed) return { code: 0 };
    if (opts.recordHistory !== false) { this.history.push(trimmed); if (this.history.length > 500) this.history.shift(); }
    let tokens;
    try { tokens = shellSplit(trimmed); } catch (e) { io.stderr(`sh: ${e.message}\n`); return { code: 2 }; }
    // Split into a list of pipelines joined by ; && ||
    const chain = [];
    let current = [];
    for (const t of tokens) {
      if (typeof t === 'object' && [';', '&&', '||'].includes(t.op)) { chain.push({ tokens: current, next: t.op }); current = []; } else current.push(t);
    }
    chain.push({ tokens: current, next: null });
    let code = 0;
    let prevOp = null;
    for (const step of chain) {
      if (prevOp === '&&' && code !== 0) { prevOp = step.next; continue; }
      if (prevOp === '||' && code === 0) { prevOp = step.next; continue; }
      if (step.tokens.length) code = (await this.runPipeline(step.tokens, io, opts)).code;
      prevOp = step.next;
      if (opts.signal && opts.signal.aborted) return { code: 130 };
    }
    return { code };
  }

  expand(word) {
    if (typeof word !== 'string') return word;
    return word.replace(/\$(\w+|\{(\w+)\})/g, (_m, a, b) => {
      const name = b || a;
      if (name === 'PWD') return this.cwd;
      return this.env[name] !== undefined ? this.env[name] : '';
    });
  }

  expandGlobs(args) {
    const out = [];
    for (const arg of args) {
      if (typeof arg === 'string' && /[*?]/.test(arg) && !arg.startsWith('-')) {
        const abs = this.resolve(arg);
        const dir = abs.slice(0, abs.lastIndexOf('/')) || '/';
        const re = globToRegex(abs.slice(abs.lastIndexOf('/') + 1));
        const matches = this.mem.list(dir).filter((n) => re.test(n) && !n.startsWith('.'));
        if (matches.length) {
          const prefix = arg.includes('/') ? arg.slice(0, arg.lastIndexOf('/') + 1) : '';
          out.push(...matches.map((m) => prefix + m));
          continue;
        }
      }
      out.push(arg);
    }
    return out;
  }

  async runPipeline(tokens, io, opts) {
    const stages = [[]];
    for (const t of tokens) {
      if (typeof t === 'object' && t.op === '|') stages.push([]);
      else stages[stages.length - 1].push(t);
    }
    let input = null;
    let code = 0;
    for (let i = 0; i < stages.length; i++) {
      const last = i === stages.length - 1;
      let words = [];
      let redirect = null;
      let errRedirect = null;
      let stdinFile = null;
      const stage = stages[i];
      for (let k = 0; k < stage.length; k++) {
        const t = stage[k];
        if (typeof t === 'object') {
          const target = this.expand(stage[k + 1]);
          k++;
          if (typeof target !== 'string') { io.stderr('sh: syntax error near redirection\n'); return { code: 2 }; }
          if (t.op === '>' || t.op === '>>') redirect = { path: target, append: t.op === '>>' };
          else if (t.op === '2>') errRedirect = target;
          else if (t.op === '&>') { redirect = { path: target, append: false }; errRedirect = '&1'; }
          else if (t.op === '<') stdinFile = target;
        } else words.push(this.expand(t));
      }
      words = this.expandGlobs(words);
      if (stdinFile) { try { input = this.readText(stdinFile); } catch (e) { io.stderr(`sh: ${e.message}\n`); return { code: 1 }; } }
      let captured = '';
      const capture = !last || redirect;
      const stageIo = {
        source: io.source,
        image: io.image,
        stdout: capture ? (d) => { captured += d; } : io.stdout,
        stderr: errRedirect === '&1' && capture ? (d) => { captured += d; } : (errRedirect && errRedirect !== '/dev/null' ? (d) => this.appendFile(errRedirect, d) : (errRedirect === '/dev/null' ? () => {} : io.stderr)),
      };
      code = (await this.runCommand(words, stageIo, { ...opts, input })).code;
      if (redirect) {
        if (redirect.path !== '/dev/null') {
          try {
            if (redirect.append) this.appendFile(redirect.path, captured);
            else this.writeText(redirect.path, captured);
          } catch (e) { io.stderr(`sh: ${e.message}\n`); code = 1; }
        }
        captured = '';
      }
      input = captured;
    }
    return { code };
  }

  appendFile(p, text) {
    const abs = this.resolve(p);
    const prev = this.mem.isFile(abs) ? this.mem.get(abs).data : new Uint8Array(0);
    const add = encoder.encode(text);
    const next = new Uint8Array(prev.length + add.length);
    next.set(prev); next.set(add, prev.length);
    this.mem.writeFile(abs, next);
  }

  async runCommand(words, io, opts) {
    if (!words.length) return { code: 0 };
    let [cmd, ...args] = words;
    // VAR=value command
    while (/^\w+=/.test(cmd) && args.length) { const [k, ...v] = cmd.split('='); this.env[k] = v.join('='); [cmd, ...args] = args; }
    if (/^\w+=/.test(cmd) && !args.length) { const [k, ...v] = cmd.split('='); this.env[k] = v.join('='); return { code: 0 }; }
    const fn = COMMANDS[cmd];
    if (fn) {
      try {
        const r = await fn.call(this, args, io, opts);
        return { code: typeof r === 'number' ? r : (r && typeof r.code === 'number' ? r.code : 0) };
      } catch (e) {
        io.stderr(`${cmd}: ${e && e.message ? e.message : e}\n`);
        return { code: 1 };
      }
    }
    // ./script.js, ./script.py, or a package bin
    const abs = this.resolve(cmd);
    if ((cmd.includes('/') || cmd.startsWith('.')) && this.mem.isFile(abs)) {
      if (/\.py$/.test(abs)) return COMMANDS.python.call(this, [abs, ...args], io, opts);
      if (/\.(m|c)?js$/.test(abs)) return COMMANDS.node.call(this, [abs, ...args], io, opts);
      if (/\.sh$/.test(abs)) return COMMANDS.sh.call(this, [abs, ...args], io, opts);
    }
    const bin = findBin(this.mem, this.projectRoot(), cmd);
    if (bin) return COMMANDS.node.call(this, [bin, ...args], io, opts);
    io.stderr(`sh: ${cmd}: command not found. Type 'help' for the list of commands.\n`);
    return { code: 127 };
  }

  projectRoot() {
    for (let dir = this.cwd; ; dir = dir.slice(0, dir.lastIndexOf('/')) || '/') {
      if (this.mem.isFile(`${dir === '/' ? '' : dir}/package.json`)) return dir;
      if (dir === '/' || dir === HOME) break;
    }
    return this.cwd;
  }

  /** Runs a command line and collects its output (for the agent tools). Output also streams to listeners. */
  async capture(line, { timeoutMs = DEFAULT_TIMEOUT_MS, signal, source = 'agent' } = {}) {
    let stdout = ''; let stderr = '';
    const images = [];
    const io = {
      source,
      stdout: (d) => { if (stdout.length < MAX_CAPTURE) stdout += d; this.emit('output', { stream: 'stdout', data: d, source }); },
      stderr: (d) => { if (stderr.length < MAX_CAPTURE) stderr += d; this.emit('output', { stream: 'stderr', data: d, source }); },
      image: (img) => images.push(img.path),
    };
    this.emit('command', { line, source, cwd: this.cwd });
    const controller = new AbortController();
    if (signal) { if (signal.aborted) controller.abort(); else signal.addEventListener('abort', () => controller.abort(), { once: true }); }
    const deadline = timeoutMs > 0 ? setTimeout(() => { io.stderr(`\n[timed out after ${Math.round(timeoutMs / 1000)}s]\n`); controller.abort(); }, timeoutMs + 2000) : null;
    const startedAt = Date.now();
    let result;
    try {
      result = await this.exec(line, io, { timeoutMs, signal: controller.signal });
    } finally {
      clearTimeout(deadline);
    }
    this.emit('command-done', { line, source, code: result.code });
    return { code: result.code, stdout, stderr, images, cwd: this.cwd, ms: Date.now() - startedAt, truncated: stdout.length >= MAX_CAPTURE || stderr.length >= MAX_CAPTURE };
  }

  /* ---------- downloads ---------- */
  async gitClone(url, dest, io) {
    const m = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:\/tree\/([^/?#]+))?\/?$/.exec(url) || /^([\w.-]+)\/([\w.-]+)(?:@([\w./-]+))?$/.exec(url);
    if (!m) throw new Error('only GitHub repositories are supported (https://github.com/owner/repo)');
    const [, owner, repo, refArg] = m;
    let ref = refArg;
    if (!ref) {
      try {
        const meta = await fetch(`https://api.github.com/repos/${owner}/${repo}`).then((r) => (r.ok ? r.json() : null));
        ref = meta && meta.default_branch ? meta.default_branch : 'main';
      } catch { ref = 'main'; }
    }
    const target = this.resolve(dest || repo);
    if (this.mem.has(target) && this.mem.list(target).length) throw new Error(`destination path '${dest || repo}' already exists and is not an empty directory`);
    io.stdout(`Cloning into '${dest || repo}'...\n`);
    const listing = await fetch(`https://data.jsdelivr.com/v1/packages/gh/${owner}/${repo}@${ref}?structure=flat`);
    if (!listing.ok) throw new Error(`repository not found or not public (${listing.status})`);
    const { files } = await listing.json();
    const wanted = files.filter((f) => f.size < 15 * 1024 * 1024);
    let doneCount = 0;
    const queue = [...wanted];
    const workerCount = 8;
    const errors = [];
    const runOne = async () => {
      while (queue.length) {
        const f = queue.shift();
        try {
          const res = await idb.cachedFetch(`https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}${f.name}`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          this.mem.writeFile(`${target}${f.name}`, new Uint8Array(await res.arrayBuffer()));
        } catch (e) { errors.push(`${f.name}: ${e.message}`); }
        doneCount++;
        if (doneCount % 25 === 0 || doneCount === wanted.length) io.stdout(`\rReceiving objects: ${Math.round((doneCount / wanted.length) * 100)}% (${doneCount}/${wanted.length})`);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, runOne));
    io.stdout(', done.\n');
    if (errors.length) io.stderr(`${errors.length} file(s) failed:\n${errors.slice(0, 5).join('\n')}\n`);
    return target;
  }
}

/* ---------- commands ---------- */
function flags(args) {
  const f = new Set(); const rest = [];
  for (const a of args) {
    if (a.startsWith('--')) f.add(a.slice(2));
    else if (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a)) for (const c of a.slice(1)) f.add(c);
    else rest.push(a);
  }
  return { f, rest };
}

function textOf(runner, files, input) {
  if (!files.length) return input || '';
  return files.map((p) => runner.readText(p)).join('');
}

const COMMANDS = {
  help(_a, io) {
    io.stdout(HELP_TEXT);
  },
  pwd(_a, io) { io.stdout(`${this.cwd}\n`); },
  cd(args, io) {
    const target = this.resolve(args[0] || HOME);
    if (!this.mem.isDir(target)) { io.stderr(`cd: ${args[0]}: No such directory\n`); return 1; }
    this.setCwd(target);
    return 0;
  },
  ls(args, io) {
    const { f, rest } = flags(args);
    const targets = rest.length ? rest : ['.'];
    let code = 0;
    for (const t of targets) {
      const abs = this.resolve(t);
      const n = this.mem.get(abs);
      if (!n) { io.stderr(`ls: cannot access '${t}': No such file or directory\n`); code = 2; continue; }
      if (targets.length > 1) io.stdout(`${t}:\n`);
      const names = n.kind === 'dir' ? this.mem.list(abs).filter((x) => f.has('a') || f.has('A') || !x.startsWith('.')) : [abs.split('/').pop()];
      if (f.has('l')) {
        for (const name of names) {
          const full = n.kind === 'dir' ? `${abs === '/' ? '' : abs}/${name}` : abs;
          const c = this.mem.get(full);
          const size = c.kind === 'dir' ? '-' : (f.has('h') ? humanSize(c.data.length) : String(c.data.length));
          const date = new Date(c.mtime).toISOString().slice(0, 16).replace('T', ' ');
          io.stdout(`${c.kind === 'dir' ? 'd' : '-'}rw-r--r--  ${size.padStart(8)}  ${date}  ${c.kind === 'dir' ? `\x1b[1;34m${name}/\x1b[0m` : name}\n`);
        }
      } else if (names.length) {
        io.stdout(`${names.map((name) => {
          const full = n.kind === 'dir' ? `${abs === '/' ? '' : abs}/${name}` : abs;
          return this.mem.isDir(full) ? `\x1b[1;34m${name}/\x1b[0m` : name;
        }).join('  ')}\n`);
      }
    }
    return code;
  },
  tree(args, io) {
    const { f, rest } = flags(args);
    const root = this.resolve(rest[0] || '.');
    const max = 400; let shown = 0;
    io.stdout(`${rest[0] || '.'}\n`);
    const walk = (dir, prefix, depth) => {
      const names = this.mem.list(dir).filter((n) => (f.has('a') || !n.startsWith('.')) && n !== 'node_modules');
      names.forEach((name, i) => {
        if (shown++ > max) return;
        const full = `${dir === '/' ? '' : dir}/${name}`;
        const lastOne = i === names.length - 1;
        io.stdout(`${prefix}${lastOne ? '└── ' : '├── '}${this.mem.isDir(full) ? `\x1b[1;34m${name}\x1b[0m` : name}\n`);
        if (this.mem.isDir(full) && depth < 6) walk(full, prefix + (lastOne ? '    ' : '│   '), depth + 1);
      });
    };
    walk(root, '', 0);
    if (shown > max) io.stdout('... (truncated)\n');
  },
  cat(args, io, opts) {
    const { f, rest } = flags(args);
    let text = textOf(this, rest, opts.input);
    if (f.has('n')) text = text.split('\n').map((l, i) => `${String(i + 1).padStart(6)}  ${l}`).join('\n');
    io.stdout(text);
  },
  echo(args, io) {
    const { f, rest } = flags(args.filter((a) => a === '-n' || a === '-e' || !a.startsWith('-') || true));
    const noNewline = args[0] === '-n';
    const words = noNewline ? args.slice(1) : (args[0] === '-e' ? args.slice(1) : args);
    let text = words.join(' ');
    if (args[0] === '-e' || f.has('e')) text = text.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    io.stdout(noNewline ? text : `${text}\n`);
    void rest;
  },
  printf(args, io) {
    const [fmt = '', ...vals] = args;
    let i = 0;
    io.stdout(fmt.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/%[sd]/g, () => vals[i++] ?? ''));
  },
  mkdir(args, io) {
    const { f, rest } = flags(args);
    for (const p of rest) {
      const abs = this.resolve(p);
      if (this.mem.has(abs) && !f.has('p')) { io.stderr(`mkdir: cannot create directory '${p}': File exists\n`); return 1; }
      const parent = abs.slice(0, abs.lastIndexOf('/')) || '/';
      if (!f.has('p') && !this.mem.isDir(parent)) { io.stderr(`mkdir: cannot create directory '${p}': No such file or directory\n`); return 1; }
      this.mem.mkdirp(abs);
    }
    return 0;
  },
  touch(args) {
    for (const p of args) {
      const abs = this.resolve(p);
      const n = this.mem.get(abs);
      this.mem.writeFile(abs, n && n.kind === 'file' ? n.data : new Uint8Array(0));
    }
  },
  rm(args, io) {
    const { f, rest } = flags(args);
    for (const p of rest) {
      const abs = this.resolve(p);
      if (abs === '/' || abs === HOME) { io.stderr(`rm: refusing to remove '${p}'\n`); return 1; }
      if (!this.mem.has(abs)) { if (!f.has('f')) { io.stderr(`rm: cannot remove '${p}': No such file or directory\n`); return 1; } continue; }
      if (this.mem.isDir(abs) && !f.has('r') && !f.has('R')) { io.stderr(`rm: cannot remove '${p}': Is a directory\n`); return 1; }
      this.mem.remove(abs);
    }
    return 0;
  },
  rmdir(args, io) {
    for (const p of args) {
      const abs = this.resolve(p);
      if (!this.mem.isDir(abs)) { io.stderr(`rmdir: '${p}': Not a directory\n`); return 1; }
      if (this.mem.list(abs).length) { io.stderr(`rmdir: '${p}': Directory not empty\n`); return 1; }
      this.mem.remove(abs);
    }
    return 0;
  },
  cp(args, io) {
    const { f, rest } = flags(args);
    if (rest.length < 2) { io.stderr('usage: cp [-r] source... dest\n'); return 1; }
    const dest = this.resolve(rest.pop());
    for (const s of rest) {
      const src = this.resolve(s);
      if (!this.mem.has(src)) { io.stderr(`cp: '${s}': No such file or directory\n`); return 1; }
      const target = this.mem.isDir(dest) ? `${dest}/${src.split('/').pop()}` : dest;
      if (this.mem.isDir(src)) {
        if (!f.has('r') && !f.has('R')) { io.stderr(`cp: -r not specified; omitting directory '${s}'\n`); return 1; }
        for (const file of this.mem.walkFiles(src)) this.mem.writeFile(target + file.slice(src.length), new Uint8Array(this.mem.get(file).data));
        this.mem.mkdirp(target);
      } else this.mem.writeFile(target, new Uint8Array(this.mem.get(src).data));
    }
    return 0;
  },
  mv(args, io) {
    if (args.length < 2) { io.stderr('usage: mv source... dest\n'); return 1; }
    const dest = this.resolve(args[args.length - 1]);
    for (const s of args.slice(0, -1)) {
      const src = this.resolve(s);
      if (!this.mem.has(src)) { io.stderr(`mv: '${s}': No such file or directory\n`); return 1; }
      const target = this.mem.isDir(dest) ? `${dest}/${src.split('/').pop()}` : dest;
      if (this.mem.has(target) && !this.mem.isDir(target)) this.mem.remove(target);
      this.mem.rename(src, target);
    }
    return 0;
  },
  head(args, io, opts) {
    const { rest } = flags(args.filter((a, i) => !(args[i - 1] === '-n')));
    const nIdx = args.indexOf('-n');
    const n = nIdx >= 0 ? parseInt(args[nIdx + 1], 10) : (args.find((a) => /^-\d+$/.test(a)) ? -parseInt(args.find((a) => /^-\d+$/.test(a)), 10) : 10);
    const lines = textOf(this, rest, opts.input).split('\n');
    io.stdout(`${lines.slice(0, n).join('\n')}\n`);
  },
  tail(args, io, opts) {
    const { rest } = flags(args.filter((a, i) => !(args[i - 1] === '-n')));
    const nIdx = args.indexOf('-n');
    const n = nIdx >= 0 ? parseInt(args[nIdx + 1], 10) : 10;
    const lines = textOf(this, rest, opts.input).replace(/\n$/, '').split('\n');
    io.stdout(`${lines.slice(-n).join('\n')}\n`);
  },
  wc(args, io, opts) {
    const { f, rest } = flags(args);
    const text = textOf(this, rest, opts.input);
    const l = (text.match(/\n/g) || []).length; const w = text.split(/\s+/).filter(Boolean).length; const c = encoder.encode(text).length;
    if (f.has('l')) io.stdout(`${l}\n`); else if (f.has('w')) io.stdout(`${w}\n`); else if (f.has('c')) io.stdout(`${c}\n`);
    else io.stdout(`${String(l).padStart(7)} ${String(w).padStart(7)} ${String(c).padStart(7)}${rest[0] ? ` ${rest[0]}` : ''}\n`);
  },
  grep(args, io, opts) {
    const { f, rest } = flags(args);
    const [pattern, ...files] = rest;
    if (!pattern) { io.stderr('usage: grep [-inrvl] pattern [file...]\n'); return 2; }
    const re = new RegExp(pattern, f.has('i') ? 'i' : '');
    let found = false;
    const scan = (text, label) => {
      text.split('\n').forEach((line, i) => {
        if (re.test(line) !== f.has('v')) {
          found = true;
          if (f.has('l')) return;
          io.stdout(`${label ? `\x1b[35m${label}\x1b[0m:` : ''}${f.has('n') ? `${i + 1}:` : ''}${line}\n`);
        }
      });
    };
    if (!files.length) scan(opts.input || '', '');
    for (const p of files) {
      const abs = this.resolve(p);
      const list = this.mem.isDir(abs) ? (f.has('r') || f.has('R') ? this.mem.walkFiles(abs).filter((x) => !x.includes('/node_modules/')) : []) : [abs];
      for (const file of list) {
        const before = found; found = false;
        scan(decoder.decode(this.mem.get(file).data), list.length > 1 || files.length > 1 ? file.replace(`${this.cwd}/`, '') : '');
        if (found && f.has('l')) io.stdout(`${file}\n`);
        found = found || before;
      }
    }
    return found ? 0 : 1;
  },
  find(args, io) {
    const root = this.resolve(args[0] && !args[0].startsWith('-') ? args[0] : '.');
    const nameIdx = args.indexOf('-name');
    const re = nameIdx >= 0 ? globToRegex(args[nameIdx + 1]) : null;
    const typeIdx = args.indexOf('-type');
    const type = typeIdx >= 0 ? args[typeIdx + 1] : null;
    const walk = (p) => {
      const n = this.mem.get(p);
      const name = p.split('/').pop();
      if ((!re || re.test(name)) && (!type || (type === 'd') === (n.kind === 'dir'))) io.stdout(`${p}\n`);
      if (n.kind === 'dir' && name !== 'node_modules') for (const c of this.mem.list(p)) walk(`${p === '/' ? '' : p}/${c}`);
    };
    if (!this.mem.has(root)) { io.stderr(`find: '${args[0]}': No such file or directory\n`); return 1; }
    walk(root);
    return 0;
  },
  du(args, io) {
    const root = this.resolve(flags(args).rest[0] || '.');
    let total = 0;
    for (const f of this.mem.walkFiles(root)) total += this.mem.get(f).data.length;
    io.stdout(`${humanSize(total)}\t${flags(args).rest[0] || '.'}\n`);
  },
  env(_a, io) { io.stdout(`${Object.entries(this.env).map(([k, v]) => `${k}=${v}`).join('\n')}\n`); },
  export(args) { for (const a of args) { const [k, ...v] = a.split('='); this.env[k] = v.join('='); } },
  unset(args) { for (const a of args) delete this.env[a]; },
  which(args, io) {
    for (const a of args) io.stdout(COMMANDS[a] ? `/usr/bin/${a}\n` : (findBin(this.mem, this.projectRoot(), a) || `${a} not found\n`));
  },
  history(_a, io) { io.stdout(`${this.history.map((h, i) => `${String(i + 1).padStart(5)}  ${h}`).join('\n')}\n`); },
  clear(_a, io) { io.stdout('\x1b[2J\x1b[H'); },
  date(_a, io) { io.stdout(`${new Date().toString()}\n`); },
  whoami(_a, io) { io.stdout('user\n'); },
  uname(args, io) { io.stdout(args.includes('-a') ? 'Linux phone code-runner wasm32 WebView\n' : 'Linux\n'); },
  true() { return 0; },
  false() { return 1; },
  sleep(args, _io, opts) {
    const ms = parseFloat(args[0] || '0') * 1000;
    return new Promise((r) => {
      const t = setTimeout(() => r(0), ms);
      if (opts.signal) opts.signal.addEventListener('abort', () => { clearTimeout(t); r(130); }, { once: true });
    });
  },
  async sh(args, io, opts) {
    if (args[0] === '-c') return this.exec(args.slice(1).join(' '), io, { ...opts, recordHistory: false });
    const script = this.readText(args[0]);
    let code = 0;
    for (const line of script.split('\n')) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      code = (await this.exec(line, io, { ...opts, recordHistory: false })).code;
      if (opts.signal && opts.signal.aborted) return 130;
    }
    return code;
  },
  jobs(_a, io) {
    const list = this.listJobs();
    io.stdout(list.length ? `${list.map((j) => `[${j.id}] ${j.label}  (${j.source}, ${j.seconds}s)`).join('\n')}\n` : 'no running jobs\n');
  },
  kill(args, io) {
    if (!args.length || args[0] === 'all' || args[0] === '-a') { this.killAll('killed'); io.stdout('killed all running jobs\n'); return 0; }
    const job = this.jobs.get(parseInt(String(args[0]).replace('%', ''), 10));
    if (!job) { io.stderr(`kill: no such job ${args[0]}\n`); return 1; }
    job.kill('killed');
    return 0;
  },
  async node(args, io, opts) {
    const evalIdx = args.findIndex((a) => a === '-e' || a === '--eval' || a === '-p' || a === '--print');
    if (args[0] === '-v' || args[0] === '--version') { io.stdout('v22.12.0 (in-app WebView runtime)\n'); return 0; }
    let path; let argv;
    if (evalIdx >= 0) {
      const print = args[evalIdx] === '-p' || args[evalIdx] === '--print';
      const code = args[evalIdx + 1] || '';
      path = `/tmp/.eval-${Date.now()}.mjs`;
      const body = print ? `console.log(await (async () => (${code}))());` : code;
      this.mem.writeFile(path, encoder.encode(body));
      argv = args.slice(evalIdx + 2);
      try {
        const { done } = this.runNode({ path, argv, io, timeoutMs: opts.timeoutMs, signal: opts.signal, label: `node -e` });
        return (await done).code;
      } finally { this.mem.remove(path); }
    }
    const fileArgs = args.filter((a) => !a.startsWith('--'));
    if (!fileArgs.length) {
      if (opts.interactive) return { code: 0, repl: 'node' };
      io.stderr('node: interactive REPL is only available in the terminal; pass a file or -e "code"\n');
      return 1;
    }
    [path, ...argv] = fileArgs;
    const abs = this.resolve(path);
    const { job, done } = this.runNode({ path: abs, argv, io, timeoutMs: opts.timeoutMs, signal: opts.signal, label: `node ${path}` });
    if (opts.onJob) opts.onJob(job);
    if (opts.input) job.stdin(opts.input, true);
    return (await done).code;
  },
  async python(args, io, opts) {
    if (args[0] === '-V' || args[0] === '--version') {
      io.stdout(`Python 3.13 (Pyodide ${PYODIDE_VERSION}, in-app)\n`);
      return 0;
    }
    if (args[0] === '-m' && args[1] === 'pip') return COMMANDS.pip.call(this, args.slice(2), io, opts);
    if (args[0] === '-c') {
      return (await this.python({ type: 'exec', code: args[1] || '', cwd: this.cwd }, { io, timeoutMs: opts.timeoutMs, signal: opts.signal, label: 'python -c' })).code;
    }
    if (!args.length) {
      if (opts.interactive) return { code: 0, repl: 'python' };
      io.stderr('python: interactive REPL is only available in the terminal; pass a file or -c "code"\n');
      return 1;
    }
    const abs = this.resolve(args[0]);
    if (!this.mem.isFile(abs)) { io.stderr(`python: can't open file '${args[0]}': No such file or directory\n`); return 2; }
    await this.flush();
    return (await this.python({ type: 'run', path: abs, argv: args.slice(1), cwd: this.cwd }, { io, timeoutMs: opts.timeoutMs, signal: opts.signal, label: `python ${args[0]}` })).code;
  },
  async pip(args, io, opts) {
    if (!args.length || args[0] === '--version' || args[0] === '-V') { io.stdout(`pip (micropip, Pyodide ${PYODIDE_VERSION})\n`); return 0; }
    return (await this.python({ type: 'pip', args }, { io, timeoutMs: Math.max(opts.timeoutMs || 0, 300_000), signal: opts.signal, label: `pip ${args.join(' ')}` })).code;
  },
  async npm(args, io, opts) {
    const [sub, ...rest] = args;
    const root = this.projectRoot();
    if (!sub || sub === 'help' || sub === '-h') { io.stdout('npm install|i [pkg...] [-D], npm uninstall <pkg>, npm ls, npm init -y, npm run <script>, npm view <pkg>\n'); return 0; }
    if (sub === '-v' || sub === '--version') { io.stdout('10.0.0 (in-app)\n'); return 0; }
    if (sub === 'init') {
      const p = `${this.cwd === '/' ? '' : this.cwd}/package.json`;
      if (this.mem.isFile(p)) { io.stdout('package.json already exists\n'); return 0; }
      const pkg = { name: this.cwd.split('/').pop() || 'app', version: '1.0.0', type: 'module', main: 'index.js', scripts: { start: 'node index.js' }, dependencies: {} };
      this.writeText(p, `${JSON.stringify(pkg, null, 2)}\n`);
      io.stdout(`Wrote to ${p}\n`);
      return 0;
    }
    if (sub === 'install' || sub === 'i' || sub === 'add') {
      const { f, rest: pkgs } = flags(rest);
      const started = Date.now();
      const result = await npmInstall(this.mem, root, pkgs, { log: io.stdout, dev: f.has('D') || f.has('save-dev'), signal: opts.signal });
      for (const w of result.warnings) io.stderr(`\x1b[33mnpm warn\x1b[0m ${w}\n`);
      io.stdout(`\nadded ${result.added} package${result.added === 1 ? '' : 's'} in ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
      return 0;
    }
    if (sub === 'uninstall' || sub === 'remove' || sub === 'rm') {
      const p = `${root === '/' ? '' : root}/package.json`;
      for (const name of rest) {
        this.mem.remove(`${root === '/' ? '' : root}/node_modules/${name}`);
        if (this.mem.isFile(p)) {
          const pkg = JSON.parse(this.readText(p));
          if (pkg.dependencies) delete pkg.dependencies[name];
          if (pkg.devDependencies) delete pkg.devDependencies[name];
          this.writeText(p, `${JSON.stringify(pkg, null, 2)}\n`);
        }
        io.stdout(`removed ${name}\n`);
      }
      return 0;
    }
    if (sub === 'ls' || sub === 'list') {
      const nm = `${root === '/' ? '' : root}/node_modules`;
      const names = this.mem.isDir(nm) ? this.mem.list(nm).flatMap((n) => (n.startsWith('@') ? this.mem.list(`${nm}/${n}`).map((s) => `${n}/${s}`) : [n])) : [];
      io.stdout(`${root}\n${names.map((n) => {
        let v = '?';
        try { v = JSON.parse(this.readText(`${nm}/${n}/package.json`)).version; } catch { /* ignore */ }
        return `├── ${n}@${v}`;
      }).join('\n')}\n`);
      return 0;
    }
    if (sub === 'run' || sub === 'run-script' || sub === 'start' || sub === 'test') {
      const name = sub === 'start' || sub === 'test' ? sub : rest[0];
      const p = `${root === '/' ? '' : root}/package.json`;
      const pkg = this.mem.isFile(p) ? JSON.parse(this.readText(p)) : {};
      const script = pkg.scripts && pkg.scripts[name];
      if (!script) {
        if (!name) { io.stdout(`Scripts:\n${Object.entries(pkg.scripts || {}).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n`); return 0; }
        io.stderr(`npm error Missing script: "${name}"\n`); return 1;
      }
      io.stdout(`\n> ${pkg.name || ''} ${name}\n> ${script}\n\n`);
      const prev = this.cwd;
      this.cwd = root;
      try { return (await this.exec(`${script} ${(sub === 'run' ? rest.slice(1) : rest).join(' ')}`, io, { ...opts, recordHistory: false })).code; } finally { this.cwd = prev; }
    }
    if (sub === 'view' || sub === 'info' || sub === 'show') {
      const res = await fetch(`https://registry.npmjs.org/${rest[0]}/latest`);
      if (!res.ok) { io.stderr(`npm error 404 '${rest[0]}' not found\n`); return 1; }
      const meta = await res.json();
      io.stdout(`${meta.name}@${meta.version}  ${meta.description || ''}\ndeps: ${Object.keys(meta.dependencies || {}).join(', ') || 'none'}\n`);
      return 0;
    }
    io.stderr(`npm: '${sub}' is not supported in the app\n`);
    return 1;
  },
  async npx(args, io, opts) {
    const [cmd, ...rest] = args.filter((a) => a !== '-y' && a !== '--yes');
    let bin = findBin(this.mem, this.projectRoot(), cmd);
    if (!bin) {
      io.stdout(`\x1b[2mnpx: installing ${cmd}...\x1b[0m\n`);
      await npmInstall(this.mem, this.projectRoot(), [cmd], { log: () => {}, save: false, signal: opts.signal });
      bin = findBin(this.mem, this.projectRoot(), cmd.replace(/@[^/]*$/, '').split('/').pop());
    }
    if (!bin) { io.stderr(`npx: could not find an executable for ${cmd}\n`); return 1; }
    return COMMANDS.node.call(this, [bin, ...rest], io, opts);
  },
  async git(args, io) {
    if (args[0] !== 'clone') { io.stderr('git: only `git clone https://github.com/owner/repo [dir]` is supported in the app\n'); return 1; }
    const rest = args.slice(1).filter((a) => !a.startsWith('-'));
    await this.gitClone(rest[0], rest[1], io);
    return 0;
  },
  async curl(args, io) {
    const { f, rest } = flags(args.filter((a, i) => args[i - 1] !== '-o'));
    const oIdx = args.indexOf('-o');
    const url = rest[0];
    if (!url) { io.stderr('usage: curl [-o file] [-s] [-L] [-I] url\n'); return 2; }
    const res = await fetch(url, { method: f.has('I') ? 'HEAD' : 'GET' });
    if (f.has('I')) { io.stdout(`HTTP ${res.status}\n${[...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n')}\n`); return 0; }
    if (oIdx >= 0 || f.has('O')) {
      const out = oIdx >= 0 ? args[oIdx + 1] : new URL(url).pathname.split('/').pop() || 'index.html';
      this.writeText(out, new Uint8Array(await res.arrayBuffer()));
      if (!f.has('s')) io.stderr(`saved ${out} (HTTP ${res.status})\n`);
    } else io.stdout(await res.text());
    return res.ok ? 0 : 22;
  },
  wget(args, io, opts) { return COMMANDS.curl.call(this, ['-O', ...args.filter((a) => !a.startsWith('-'))], io, opts); },
  open(args, io) {
    const abs = this.resolve(args[0] || '');
    if (!this.mem.isFile(abs)) { io.stderr(`open: '${args[0]}': No such file\n`); return 1; }
    this.emit('show_html', { path: abs });
    io.stdout(`opened ${abs} in the viewer\n`);
    return 0;
  },
  edit(args, io) {
    const abs = this.resolve(args[0] || '');
    this.emit('edit', { path: abs });
    io.stdout(`editing ${abs}\n`);
  },
  async anatomy(args, io, opts) {
    const dir = `${HOME}/anatomy`;
    const sub = args[0] || 'help';
    if (sub === 'install' || !this.mem.isDir(dir)) {
      if (!this.mem.isDir(dir)) await this.gitClone('https://github.com/wheresryan22/anatomy', dir, io);
      if (sub === 'install') { io.stdout(`anatomy skill ready in ${dir}. Read ${dir}/SKILL.md, then: anatomy build <example>\n`); return 0; }
    }
    if (sub === 'list') {
      io.stdout(`${this.mem.list(`${dir}/examples`).filter((n) => this.mem.isDir(`${dir}/examples/${n}`)).join('\n')}\n`);
      return 0;
    }
    if (sub === 'build') {
      const name = args[1];
      const exDir = `${dir}/examples/${name}`;
      if (!name || !this.mem.isFile(`${exDir}/build.mjs`)) { io.stderr(`anatomy: no build.mjs in examples/${name || '<name>'}. Try: anatomy list\n`); return 1; }
      const prev = this.cwd;
      this.setCwd(exDir);
      try {
        const code = await COMMANDS.node.call(this, [`${exDir}/build.mjs`, ...args.slice(2)], io, opts);
        if (code !== 0) return code;
      } finally { this.setCwd(prev); }
      const html = `${exDir}/${name}.html`;
      if (this.mem.isFile(html)) {
        io.stdout(`built ${html}\n`);
        if (!args.includes('--no-open')) this.emit('show_html', { path: html });
      }
      return 0;
    }
    io.stdout('anatomy install | list | build <example> [--no-open]\n');
    return 0;
  },
  async reset(args, io) {
    if (args[0] !== '--yes') { io.stderr('reset deletes every file in the workspace. Run `reset --yes` to confirm.\n'); return 1; }
    this.killAll('reset');
    this.killPython('reset');
    for (const name of this.mem.list('/')) this.mem.remove(`/${name}`);
    await idb.clear('files');
    this.mem.mkdirp(HOME); this.mem.mkdirp('/tmp');
    this.setCwd(HOME);
    io.stdout('workspace cleared\n');
    return 0;
  },
  async cache(args, io) {
    if (args[0] === 'clear') { await idb.clear('cache'); io.stdout('download cache cleared\n'); return 0; }
    const s = await idb.cacheStats();
    io.stdout(`offline cache: ${s.entries} files, ${humanSize(s.bytes)}B (Pyodide, wheels, npm tarballs, cloned repos)\n`);
    return 0;
  },
};
COMMANDS.python3 = COMMANDS.python;
COMMANDS.pip3 = COMMANDS.pip;
COMMANDS.ll = function ll(args, io, opts) { return COMMANDS.ls.call(this, ['-la', ...args], io, opts); };
COMMANDS.show = COMMANDS.open;
COMMANDS.bash = COMMANDS.sh;
COMMANDS['.'] = COMMANDS.sh;
COMMANDS.source = COMMANDS.sh;

export const COMMAND_NAMES = Object.keys(COMMANDS);

const HELP_TEXT = `\x1b[1mCode Runner\x1b[0m — a sandboxed Linux-like shell inside the app.

  files     ls [-la] cd pwd cat [-n] head tail wc grep [-rinvl] find tree du
            mkdir [-p] touch rm [-rf] rmdir cp [-r] mv echo printf
  node      node file.js [args] | node -e "code" | node (REPL) | npx <bin>
  npm       npm install [pkg...] [-D] | npm uninstall | npm ls | npm init -y | npm run <script>
  python    python file.py | python -c "code" | python (REPL)
  pip       pip install <pkg> | pip list | pip uninstall   (numpy, pandas, matplotlib, scipy...)
  web       git clone https://github.com/owner/repo [dir] | curl [-o f] url | wget url
  view      open file.html   (interactive viewer) | edit file
  anatomy   anatomy install | anatomy list | anatomy build <example>
  jobs      jobs | kill <id> | kill all | Ctrl+C stops the running program
  other     env export clear history date sleep sh -c "..." cache [clear] reset --yes

  ; && || | > >> 2> < work. Files live in IndexedDB and survive app restarts.
  Downloads (Pyodide, wheels, npm tarballs) are cached, so they work offline afterwards.
`;

const WELCOME_README = `# Code Runner workspace

This folder is shared by the terminal, Node (JS worker) and Python (Pyodide).
Try:

    node -e "console.log(process.version)"
    python -c "import sys; print(sys.version)"
    pip install numpy && python -c "import numpy; print(numpy.arange(5))"
    npm install lodash && node -e "import('lodash').then(m => console.log(m.default.chunk([1,2,3,4], 2)))"
    anatomy build dial-indicator
`;

let singleton = null;
export function getRunner() {
  if (!singleton) singleton = new CodeRunner();
  return singleton;
}
