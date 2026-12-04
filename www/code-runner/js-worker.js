/*
 * Code Runner JS worker: a Node-like runtime on the WebView's own JS engine.
 *
 * Host -> worker messages
 *   { type: 'init', files, cwd, env }            mirror of the virtual filesystem
 *   { type: 'fs', change }                       a change made elsewhere (Python, shell)
 *   { type: 'run', id, path?, code?, argv, cwd } run a file (`node file.js`) or code
 *   { type: 'eval', id, code }                   REPL line, keeps state between lines
 *   { type: 'stdin', data }                      text typed while a program runs
 * Worker -> host messages
 *   { type: 'ready' } { type: 'stdout'|'stderr', data } { type: 'fs', change }
 *   { type: 'exit', id, code, value? }
 *
 * One worker per run: the host terminates it to kill a runaway program.
 */
import { Buffer } from './vendor/buffer.js';
import EventEmitterDefault, { EventEmitter } from './vendor/events.js';
import * as lexer from './vendor/es-module-lexer.js';
import * as fflate from './vendor/fflate.js';
import { MemFS, decoder } from './memfs.js';
import pathMod, { setCwdProvider } from './node-path.js';
import { createFs, constants as fsConstants } from './node-fs.js';
import utilMod, { format, inspect } from './node-util.js';
import cryptoMod from './node-crypto.js';

const mem = new MemFS();
let cwd = '/home/user';
let runId = null;
const post = (msg, transfer) => self.postMessage(msg, transfer || []);
mem.onChange = (change) => post({ type: 'fs', change });
setCwdProvider(() => cwd);

/* ---------------- stdout / stderr / console ---------------- */

function writer(kind) {
  const stream = new EventEmitter();
  stream.isTTY = false;
  stream.columns = 100; stream.rows = 30;
  stream.writable = true;
  stream.fd = kind === 'stdout' ? 1 : 2;
  stream.write = (chunk, enc, cb) => {
    if (typeof enc === 'function') cb = enc;
    const data = typeof chunk === 'string' ? chunk : (chunk instanceof Uint8Array ? decoder.decode(chunk) : String(chunk));
    post({ type: kind, data });
    if (typeof cb === 'function') queueMicrotask(cb);
    return true;
  };
  stream.end = (chunk) => { if (chunk) stream.write(chunk); };
  stream.getColorDepth = () => 8;
  stream.hasColors = () => true;
  stream.cursorTo = () => true; stream.clearLine = () => true; stream.moveCursor = () => true;
  return stream;
}

const stdout = writer('stdout');
const stderr = writer('stderr');

const stdin = new EventEmitter();
stdin.isTTY = false;
stdin.fd = 0;
stdin._buffer = '';
stdin.setEncoding = () => stdin;
stdin.setRawMode = () => stdin;
stdin.resume = () => stdin;
stdin.pause = () => stdin;
stdin.unref = () => stdin;
stdin.ref = () => stdin;

const counts = new Map();
const timers = new Map();
let groupIndent = '';
const out = (stream, args) => stream.write(`${groupIndent}${format(...args).split('\n').join(`\n${groupIndent}`)}\n`);
const nodeConsole = {
  log: (...a) => out(stdout, a),
  info: (...a) => out(stdout, a),
  debug: (...a) => out(stdout, a),
  warn: (...a) => out(stderr, a),
  error: (...a) => out(stderr, a),
  trace: (...a) => out(stderr, [`Trace: ${format(...a)}\n${new Error().stack.split('\n').slice(2).join('\n')}`]),
  dir: (v, o) => stdout.write(`${inspect(v, o)}\n`),
  table: (data) => {
    if (!data || typeof data !== 'object') return out(stdout, [data]);
    const rows = Object.entries(data);
    const cols = [...new Set(rows.flatMap(([, v]) => (v && typeof v === 'object' ? Object.keys(v) : ['Values'])))];
    const lines = [['(index)', ...cols]];
    for (const [k, v] of rows) lines.push([k, ...cols.map((c) => (v && typeof v === 'object' ? (c in v ? inspect(v[c]) : '') : (c === 'Values' ? inspect(v) : '')))]);
    const widths = lines[0].map((_, i) => Math.max(...lines.map((l) => String(l[i]).length)));
    const fmtRow = (l) => `│ ${l.map((c, i) => String(c).padEnd(widths[i])).join(' │ ')} │`;
    stdout.write(`${[fmtRow(lines[0]), ...lines.slice(1).map(fmtRow)].join('\n')}\n`);
  },
  assert: (cond, ...a) => { if (!cond) out(stderr, ['Assertion failed', ...a]); },
  count: (l = 'default') => { counts.set(l, (counts.get(l) || 0) + 1); out(stdout, [`${l}: ${counts.get(l)}`]); },
  countReset: (l = 'default') => counts.delete(l),
  time: (l = 'default') => timers.set(l, performance.now()),
  timeLog: (l = 'default', ...a) => out(stdout, [`${l}: ${(performance.now() - (timers.get(l) || 0)).toFixed(3)}ms`, ...a]),
  timeEnd: (l = 'default') => { out(stdout, [`${l}: ${(performance.now() - (timers.get(l) || 0)).toFixed(3)}ms`]); timers.delete(l); },
  group: (...a) => { if (a.length) out(stdout, a); groupIndent += '  '; },
  groupCollapsed: (...a) => { if (a.length) out(stdout, a); groupIndent += '  '; },
  groupEnd: () => { groupIndent = groupIndent.slice(2); },
  clear: () => stdout.write('\x1b[2J\x1b[H'),
};

/* ---------------- process ---------------- */

class ExitSignal extends Error {
  constructor(code) { super(`process.exit(${code})`); this.exitCode = code; }
}

const processObj = Object.assign(new EventEmitter(), {
  title: 'node',
  version: 'v22.12.0',
  versions: { node: '22.12.0', v8: 'webview', modules: '127', 'code-runner': '1' },
  release: { name: 'node' },
  platform: 'linux',
  arch: 'wasm32',
  pid: 42,
  ppid: 1,
  execPath: '/usr/local/bin/node',
  execArgv: [],
  argv: ['/usr/local/bin/node'],
  argv0: 'node',
  env: { HOME: '/home/user', USER: 'user', PATH: '/usr/local/bin:/usr/bin:/bin', TERM: 'xterm-256color', LANG: 'en_US.UTF-8', NODE_ENV: 'development' },
  exitCode: undefined,
  stdout, stderr, stdin,
  features: { inspector: false },
  config: { variables: {} },
  cwd: () => cwd,
  chdir: (dir) => {
    const next = pathMod.resolve(dir);
    if (!mem.isDir(next)) throw Object.assign(new Error(`ENOENT: no such file or directory, chdir '${dir}'`), { code: 'ENOENT' });
    cwd = next;
  },
  exit: (code) => { throw new ExitSignal(code === undefined ? (processObj.exitCode || 0) : code); },
  abort: () => { throw new ExitSignal(134); },
  kill: () => true,
  umask: () => 0o22,
  uptime: () => performance.now() / 1000,
  hrtime: Object.assign((prev) => {
    const t = performance.now();
    let s = Math.floor(t / 1000); let ns = Math.floor((t % 1000) * 1e6);
    if (prev) { s -= prev[0]; ns -= prev[1]; if (ns < 0) { s--; ns += 1e9; } }
    return [s, ns];
  }, { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) }),
  memoryUsage: Object.assign(() => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }), { rss: () => 0 }),
  cpuUsage: () => ({ user: 0, system: 0 }),
  resourceUsage: () => ({}),
  nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
  emitWarning: (w) => stderr.write(`(node) Warning: ${w && w.message ? w.message : w}\n`),
  getuid: () => 1000, getgid: () => 1000, geteuid: () => 1000, getegid: () => 1000,
  binding: () => { throw new Error('process.binding is not supported'); },
});

/* ---------------- builtin modules ---------------- */

const fsMod = createFs(mem);
let streamMod = null;
let stringDecoderMod = null;

function unsupported(name, hint) {
  const fail = () => { throw Object.assign(new Error(`node:${name} is not available in the in-app runtime. ${hint}`), { code: 'ERR_NOT_SUPPORTED' }); };
  return new Proxy({}, { get: (_t, key) => (key === '__esModule' || key === 'then' || typeof key === 'symbol' ? undefined : fail) });
}

const timersPromises = {
  setTimeout: (ms, value) => new Promise((r) => setTimeout(() => r(value), ms)),
  setImmediate: (value) => new Promise((r) => setTimeout(() => r(value), 0)),
  setInterval: async function* (ms, value) { while (true) { await new Promise((r) => setTimeout(r, ms)); yield value; } },
  scheduler: { wait: (ms) => new Promise((r) => setTimeout(r, ms)), yield: () => new Promise((r) => setTimeout(r, 0)) },
};

function makeAssert() {
  class AssertionError extends Error {
    constructor(opts) { super(opts.message || 'Assertion failed'); this.name = 'AssertionError'; this.code = 'ERR_ASSERTION'; Object.assign(this, opts); }
  }
  const fail = (message, actual, expected, operator) => { throw message instanceof Error ? message : new AssertionError({ message: message || `${inspect(actual)} ${operator} ${inspect(expected)}`, actual, expected, operator }); };
  const assert = (v, m) => { if (!v) fail(m || 'The expression evaluated to a falsy value', v, true, '=='); };
  Object.assign(assert, {
    ok: assert,
    AssertionError,
    fail: (m) => fail(m || 'Failed'),
    equal: (a, b, m) => { if (a != b) fail(m, a, b, '=='); }, // eslint-disable-line eqeqeq
    notEqual: (a, b, m) => { if (a == b) fail(m, a, b, '!='); }, // eslint-disable-line eqeqeq
    strictEqual: (a, b, m) => { if (!Object.is(a, b)) fail(m, a, b, '==='); },
    notStrictEqual: (a, b, m) => { if (Object.is(a, b)) fail(m, a, b, '!=='); },
    deepEqual: (a, b, m) => { if (!utilMod.isDeepStrictEqual(a, b)) fail(m, a, b, 'deepEqual'); },
    deepStrictEqual: (a, b, m) => { if (!utilMod.isDeepStrictEqual(a, b)) fail(m, a, b, 'deepStrictEqual'); },
    notDeepStrictEqual: (a, b, m) => { if (utilMod.isDeepStrictEqual(a, b)) fail(m, a, b, 'notDeepStrictEqual'); },
    match: (s, re, m) => { if (!re.test(s)) fail(m, s, re, 'match'); },
    throws: (fn, _e, m) => { try { fn(); } catch { return; } fail(m || 'Missing expected exception.'); },
    doesNotThrow: (fn) => fn(),
    rejects: async (p, _e, m) => { try { await (typeof p === 'function' ? p() : p); } catch { return; } fail(m || 'Missing expected rejection.'); },
    doesNotReject: async (p) => { await (typeof p === 'function' ? p() : p); },
    ifError: (e) => { if (e !== null && e !== undefined) throw e; },
  });
  assert.strict = assert;
  return assert;
}

const os = {
  EOL: '\n', platform: () => 'linux', type: () => 'Linux', arch: () => 'wasm32', release: () => 'code-runner', version: () => '#1',
  homedir: () => '/home/user', tmpdir: () => '/tmp', hostname: () => 'phone', endianness: () => 'LE', machine: () => 'wasm32',
  cpus: () => Array.from({ length: (self.navigator && navigator.hardwareConcurrency) || 4 }, () => ({ model: 'webview', speed: 0, times: {} })),
  availableParallelism: () => (self.navigator && navigator.hardwareConcurrency) || 4,
  totalmem: () => 4 * 2 ** 30, freemem: () => 2 * 2 ** 30, uptime: () => performance.now() / 1000, loadavg: () => [0, 0, 0],
  networkInterfaces: () => ({}), userInfo: () => ({ username: 'user', uid: 1000, gid: 1000, shell: '/bin/sh', homedir: '/home/user' }),
  constants: { signals: {}, errno: {} }, devNull: '/dev/null',
};

const urlMod = {
  URL, URLSearchParams,
  fileURLToPath: (u) => {
    const s = typeof u === 'string' ? u : u.href;
    if (!s.startsWith('file:')) throw Object.assign(new TypeError('The URL must be of scheme file'), { code: 'ERR_INVALID_URL_SCHEME' });
    return decodeURIComponent(new URL(s).pathname);
  },
  pathToFileURL: (p) => new URL(`file://${encodeURI(pathMod.resolve(p))}`),
  format: (u) => (typeof u === 'string' ? u : u.href || String(u)),
  parse: (s) => { try { const u = new URL(s); return { href: u.href, protocol: u.protocol, host: u.host, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, query: u.search.slice(1), hash: u.hash }; } catch { return { href: s, pathname: s }; } },
  resolve: (from, to) => new URL(to, new URL(from, 'resolve://')).href.replace(/^resolve:\/\//, ''),
  domainToASCII: (d) => d, domainToUnicode: (d) => d,
};

const querystring = {
  parse: (s) => Object.fromEntries(new URLSearchParams(s)),
  stringify: (o) => new URLSearchParams(Object.entries(o || {}).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]))).toString(),
  escape: encodeURIComponent, unescape: decodeURIComponent,
};
querystring.decode = querystring.parse; querystring.encode = querystring.stringify;

const zlib = {
  gzipSync: (d, o) => Buffer.from(fflate.gzipSync(toU8(d), o)),
  gunzipSync: (d) => Buffer.from(fflate.gunzipSync(toU8(d))),
  deflateSync: (d, o) => Buffer.from(fflate.zlibSync(toU8(d), o)),
  inflateSync: (d) => Buffer.from(fflate.unzlibSync(toU8(d))),
  deflateRawSync: (d, o) => Buffer.from(fflate.deflateSync(toU8(d), o)),
  inflateRawSync: (d) => Buffer.from(fflate.inflateSync(toU8(d))),
  unzipSync: (d) => Buffer.from(fflate.decompressSync(toU8(d))),
  constants: {},
};
for (const name of ['gzip', 'gunzip', 'deflate', 'inflate', 'deflateRaw', 'inflateRaw', 'unzip']) {
  zlib[name] = (d, o, cb) => { if (typeof o === 'function') cb = o; try { const r = zlib[`${name}Sync`](d); queueMicrotask(() => cb(null, r)); } catch (e) { queueMicrotask(() => cb(e)); } };
}
function toU8(d) { return typeof d === 'string' ? new TextEncoder().encode(d) : new Uint8Array(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d); }

const readline = {
  createInterface: ({ input } = {}) => {
    const rl = new EventEmitter();
    let closed = false;
    const pending = [];
    const onLine = (line) => { if (pending.length) pending.shift()(line); else rl.emit('line', line); };
    (input || stdin).on('line', onLine);
    rl.question = (q, opts, cb) => { if (typeof opts === 'function') cb = opts; stdout.write(q); const p = new Promise((r) => pending.push(r)); if (cb) p.then(cb); return p; };
    rl.close = () => { if (!closed) { closed = true; (input || stdin).off('line', onLine); rl.emit('close'); } };
    rl.setPrompt = (p) => { rl._prompt = p; };
    rl.prompt = () => stdout.write(rl._prompt || '> ');
    rl.write = (d) => stdout.write(d);
    rl.pause = () => rl; rl.resume = () => rl;
    rl[Symbol.asyncIterator] = async function* () { while (!closed) yield await new Promise((r) => pending.push(r)); };
    return rl;
  },
  clearLine: () => true, cursorTo: () => true, moveCursor: () => true, emitKeypressEvents: () => {},
};
const readlinePromises = { createInterface: (o) => { const rl = readline.createInterface(o); const q = rl.question; rl.question = (s) => q(s); return rl; } };

class AsyncLocalStorage {
  run(store, fn, ...a) { const prev = this._store; this._store = store; try { return fn(...a); } finally { this._store = prev; } }
  getStore() { return this._store; }
  enterWith(store) { this._store = store; }
  disable() { this._store = undefined; }
}

const childHint = 'There is no real shell process on the phone: run code with node/python directly, or use the agent\'s run_command tool.';
const netHint = 'Use the global fetch() instead (HTTP requests work, raw sockets and servers do not).';

const builtinFactories = {
  fs: () => fsMod,
  'fs/promises': () => fsMod.promises,
  path: () => pathMod,
  'path/posix': () => pathMod,
  url: () => urlMod,
  util: () => utilMod,
  'util/types': () => utilMod.types,
  events: () => EventEmitterDefault,
  buffer: () => ({ Buffer, constants: { MAX_LENGTH: 2 ** 31 - 1 }, kMaxLength: 2 ** 31 - 1, Blob, atob, btoa, File: self.File }),
  process: () => processObj,
  os: () => os,
  crypto: () => cryptoMod,
  stream: () => streamMod,
  'stream/promises': () => ({ pipeline: streamMod.promises.pipeline, finished: streamMod.promises.finished }),
  'stream/web': () => ({ ReadableStream, WritableStream, TransformStream, TextEncoderStream, TextDecoderStream }),
  string_decoder: () => stringDecoderMod,
  assert: () => makeAssert(),
  'assert/strict': () => makeAssert(),
  timers: () => ({ setTimeout, clearTimeout, setInterval, clearInterval, setImmediate: self.setImmediate, clearImmediate: self.clearImmediate, promises: timersPromises }),
  'timers/promises': () => timersPromises,
  perf_hooks: () => ({ performance, PerformanceObserver: self.PerformanceObserver }),
  querystring: () => querystring,
  zlib: () => zlib,
  readline: () => readline,
  'readline/promises': () => readlinePromises,
  module: () => moduleMod,
  worker_threads: () => ({ isMainThread: true, parentPort: null, workerData: null, threadId: 0, Worker: unsupported('worker_threads', 'Use async code instead.').Worker }),
  async_hooks: () => ({ AsyncLocalStorage, AsyncResource: class {}, createHook: () => ({ enable() {}, disable() {} }), executionAsyncId: () => 1 }),
  tty: () => ({ isatty: () => false, ReadStream: class {}, WriteStream: class {} }),
  v8: () => ({ getHeapStatistics: () => ({}), serialize: (v) => Buffer.from(JSON.stringify(v)), deserialize: (b) => JSON.parse(b.toString()) }),
  vm: () => ({
    runInNewContext: (code, ctx = {}) => new Function(...Object.keys(ctx), `return eval(${JSON.stringify(code)})`)(...Object.values(ctx)),
    runInThisContext: (code) => (0, eval)(code),
    createContext: (o = {}) => o,
    isContext: () => true,
    Script: class { constructor(c) { this.c = c; } runInThisContext() { return (0, eval)(this.c); } runInNewContext(ctx = {}) { return new Function(...Object.keys(ctx), `return eval(${JSON.stringify(this.c)})`)(...Object.values(ctx)); } },
  }),
  diagnostics_channel: () => ({ channel: () => ({ hasSubscribers: false, publish() {}, subscribe() {}, unsubscribe() {} }), hasSubscribers: () => false, subscribe() {}, unsubscribe() {} }),
  constants: () => fsConstants,
  punycode: () => ({ toASCII: (s) => s, toUnicode: (s) => s }),
  child_process: () => unsupported('child_process', childHint),
  cluster: () => unsupported('cluster', childHint),
  http: () => unsupported('http', netHint),
  https: () => unsupported('https', netHint),
  http2: () => unsupported('http2', netHint),
  net: () => unsupported('net', netHint),
  tls: () => unsupported('tls', netHint),
  dgram: () => unsupported('dgram', netHint),
  dns: () => unsupported('dns', netHint),
  inspector: () => unsupported('inspector', ''),
  repl: () => unsupported('repl', 'Type `node` in the terminal for a REPL.'),
  sqlite: () => unsupported('sqlite', 'Use sql.js (npm install sql.js) or Python\'s sqlite3.'),
  test: () => unsupported('test', 'Use plain assert.'),
};
const builtinCache = new Map();

function builtinName(spec) {
  const name = spec.startsWith('node:') ? spec.slice(5) : spec;
  return Object.prototype.hasOwnProperty.call(builtinFactories, name) ? name : null;
}

function getBuiltin(name) {
  if (!builtinCache.has(name)) builtinCache.set(name, builtinFactories[name]());
  return builtinCache.get(name);
}

/* ---------------- resolution ---------------- */

const EXTS = ['', '.js', '.mjs', '.cjs', '.json', '/index.js', '/index.mjs', '/index.cjs', '/index.json'];

function readJson(p) {
  try { return JSON.parse(decoder.decode(mem.get(p).data)); } catch { return null; }
}

function tryFile(base) {
  for (const ext of EXTS) {
    const p = base + ext;
    if (mem.isFile(p)) return p;
  }
  if (mem.isDir(base) && mem.isFile(`${base}/package.json`)) {
    const pkg = readJson(`${base}/package.json`) || {};
    const entry = pickExport(pkg.exports, '.') || pkg.module || pkg.main;
    if (entry) { const hit = tryFile(pathMod.join(base, entry)); if (hit) return hit; }
  }
  return null;
}

const CONDITIONS = ['browser', 'worker', 'import', 'module', 'node', 'require', 'default'];

function pickCondition(target) {
  if (typeof target === 'string' || target === null) return target;
  if (Array.isArray(target)) { for (const t of target) { const r = pickCondition(t); if (r) return r; } return null; }
  if (typeof target === 'object') {
    for (const c of CONDITIONS) if (c in target) { const r = pickCondition(target[c]); if (r) return r; }
  }
  return null;
}

function pickExport(exportsField, sub) {
  if (!exportsField) return null;
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) return sub === '.' ? pickCondition(exportsField) : null;
  const keys = Object.keys(exportsField);
  if (!keys.some((k) => k.startsWith('.'))) return sub === '.' ? pickCondition(exportsField) : null;
  if (sub in exportsField) return pickCondition(exportsField[sub]);
  for (const key of keys) {
    const star = key.indexOf('*');
    if (star === -1) continue;
    const pre = key.slice(0, star); const post = key.slice(star + 1);
    if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= key.length - 1) {
      const mid = sub.slice(pre.length, sub.length - post.length);
      const t = pickCondition(exportsField[key]);
      return t ? t.split('*').join(mid) : null;
    }
  }
  return null;
}

function resolveSpec(spec, fromDir) {
  if (builtinName(spec)) return { builtin: builtinName(spec) };
  if (/^(https?:|data:|blob:)/.test(spec)) return { url: spec };
  if (spec.startsWith('file://')) spec = decodeURIComponent(spec.slice(7));
  if (spec.startsWith('/') || spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') {
    const hit = tryFile(pathMod.resolve(fromDir, spec));
    if (hit) return { path: hit };
    throw notFound(spec, fromDir);
  }
  // Bare specifier: walk up node_modules.
  const parts = spec.split('/');
  const pkgName = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  const sub = spec.slice(pkgName.length);
  for (let dir = fromDir; ; dir = pathMod.dirname(dir)) {
    const base = `${dir === '/' ? '' : dir}/node_modules/${pkgName}`;
    if (mem.isDir(base)) {
      const pkg = readJson(`${base}/package.json`) || {};
      const exp = pickExport(pkg.exports, sub ? `.${sub}` : '.');
      const target = exp ? pathMod.join(base, exp) : (sub ? base + sub : null);
      const hit = target ? tryFile(target) : tryFile(base);
      if (hit) return { path: hit };
    }
    if (dir === '/') break;
  }
  throw notFound(spec, fromDir, true);
}

function notFound(spec, fromDir, bare) {
  const err = new Error(bare
    ? `Cannot find package '${spec}' imported from ${fromDir}. Install it first: npm install ${spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]}`
    : `Cannot find module '${spec}' from ${fromDir}`);
  err.code = bare ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND';
  return err;
}

function isEsm(p, src) {
  if (p.endsWith('.mjs')) return true;
  if (p.endsWith('.cjs') || p.endsWith('.json')) return false;
  for (let dir = pathMod.dirname(p); ; dir = pathMod.dirname(dir)) {
    const pj = `${dir === '/' ? '' : dir}/package.json`;
    if (mem.isFile(pj)) {
      const pkg = readJson(pj) || {};
      if (pkg.type === 'module') return true;
      if (pkg.type === 'commonjs') return false;
      break;
    }
    if (dir === '/') break;
  }
  // No "type": detect syntax like Node 22 does.
  try {
    const [imports, exports] = lexer.parse(src);
    return exports.length > 0 || imports.some((i) => i.d === -1 || i.d === -2);
  } catch { return false; }
}

/* ---------------- CommonJS ---------------- */

const cjsCache = new Map();

function stripShebang(src) { return src.startsWith('#!') ? `//${src.slice(2)}` : src; }

function makeRequire(fromPath) {
  const fromDir = pathMod.dirname(fromPath);
  const req = (spec) => {
    const r = resolveSpec(spec, fromDir);
    if (r.builtin) return getBuiltin(r.builtin);
    if (r.url) throw new Error(`require() of a URL is not supported: ${spec}. Use import().`);
    return loadCjs(r.path);
  };
  req.resolve = (spec) => { const r = resolveSpec(spec, fromDir); return r.builtin ? spec : (r.path || r.url); };
  req.resolve.paths = () => [];
  req.cache = cjsCache;
  req.main = undefined;
  return req;
}

function loadCjs(p) {
  if (cjsCache.has(p)) return cjsCache.get(p).exports;
  const src = decoder.decode(mem.get(p).data);
  const module = { id: p, filename: p, path: pathMod.dirname(p), exports: {}, loaded: false, children: [], paths: [] };
  module.require = makeRequire(p);
  cjsCache.set(p, module);
  if (p.endsWith('.json')) { module.exports = JSON.parse(src); module.loaded = true; return module.exports; }
  if (isEsm(p, src)) {
    const err = new Error(`require() of ES Module ${p} is not supported here. Use import() or an .mjs entry.`);
    err.code = 'ERR_REQUIRE_ESM';
    cjsCache.delete(p);
    throw err;
  }
  let fn;
  try {
    fn = new Function('exports', 'require', 'module', '__filename', '__dirname', `${stripShebang(src)}\n//# sourceURL=file://${p}`);
  } catch (e) { cjsCache.delete(p); e.message = `${p}: ${e.message}`; throw e; }
  try {
    fn.call(module.exports, module.exports, module.require, module, p, pathMod.dirname(p));
  } catch (e) { cjsCache.delete(p); throw e; }
  module.loaded = true;
  return module.exports;
}

const moduleMod = {
  createRequire: (from) => makeRequire(typeof from === 'string' ? (from.startsWith('file:') ? urlMod.fileURLToPath(from) : from) : urlMod.fileURLToPath(from.href)),
  builtinModules: Object.keys(builtinFactories),
  isBuiltin: (s) => !!builtinName(s),
  register: () => {},
  Module: class Module {},
};

/* ---------------- ES modules (blob URL linking) ---------------- */

const esmUrls = new Map();     // path -> blob url
const linking = new Map();     // path -> Promise<url>
const blobToPath = new Map();
const IDENT = /^[A-Za-z_$][\w$]*$/;
const RESERVED = new Set(['default', 'class', 'function', 'var', 'let', 'const', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'return', 'new', 'delete', 'typeof', 'instanceof', 'in', 'of', 'void', 'this', 'super', 'import', 'export', 'extends', 'try', 'catch', 'finally', 'throw', 'with', 'yield', 'await', 'enum', 'null', 'true', 'false', 'debugger', 'static', 'implements', 'interface', 'package', 'private', 'protected', 'public', 'arguments', 'eval']);

function blobUrl(code, label) {
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  if (label) blobToPath.set(url, label);
  return url;
}

function facadeFor(globalExpr, value, label) {
  const names = value && (typeof value === 'object' || typeof value === 'function')
    ? Object.keys(value).filter((k) => IDENT.test(k) && !RESERVED.has(k))
    : [];
  const lines = [`const m = ${globalExpr};`, 'export default m;'];
  if (names.length) lines.push(`export const { ${names.join(', ')} } = m;`);
  return blobUrl(lines.join('\n'), label);
}

const builtinUrls = new Map();
function builtinUrl(name) {
  if (!builtinUrls.has(name)) builtinUrls.set(name, facadeFor(`globalThis.__nkBuiltin(${JSON.stringify(name)})`, getBuiltin(name), `node:${name}`));
  return builtinUrls.get(name);
}

const cjsFacades = new Map();
function cjsFacadeUrl(p) {
  if (!cjsFacades.has(p)) {
    const value = loadCjs(p);
    cjsFacades.set(p, facadeFor(`globalThis.__nkRequireAbs(${JSON.stringify(p)})`, value, p));
  }
  return cjsFacades.get(p);
}

async function urlForResolved(r, stack) {
  if (r.builtin) return builtinUrl(r.builtin);
  if (r.url) return r.url;
  return linkEsm(r.path, stack);
}

async function linkEsm(p, stack = []) {
  if (esmUrls.has(p)) return esmUrls.get(p);
  if (stack.includes(p)) {
    throw new Error(`Circular ES module import is not supported in the in-app runtime: ${[...stack.slice(stack.indexOf(p)), p].join(' -> ')}`);
  }
  if (linking.has(p)) return linking.get(p);
  const job = (async () => {
    const raw = decoder.decode(mem.get(p).data);
    if (p.endsWith('.json')) return blobUrl(`export default ${raw.trim() || 'null'};`, p);
    if (!isEsm(p, raw)) return cjsFacadeUrl(p);
    const src = stripShebang(raw);
    await lexer.init;
    const [imports] = lexer.parse(src, p);
    const dir = pathMod.dirname(p);
    const edits = [];
    for (const imp of imports) {
      if (imp.d === -2) {
        edits.push([imp.s, imp.e, `globalThis.__nkMeta(${JSON.stringify(p)})`]);
      } else if (imp.d > -1) {
        // import(x) -> globalThis.__nkImport("/from.js", x)
        edits.push([imp.ss, imp.d + 1, `globalThis.__nkImport(${JSON.stringify(p)}, `]);
      } else if (imp.n !== undefined) {
        const r = resolveSpec(imp.n, dir);
        const url = await urlForResolved(r, [...stack, p]);
        edits.push([imp.s, imp.e, url]);
      }
    }
    edits.sort((a, b) => b[0] - a[0]);
    let code = src;
    for (const [s, e, text] of edits) code = code.slice(0, s) + text + code.slice(e);
    return blobUrl(`${code}\n//# sourceURL=file://${p}`, p);
  })();
  linking.set(p, job);
  try {
    const url = await job;
    esmUrls.set(p, url);
    return url;
  } finally {
    linking.delete(p);
  }
}

const metas = new Map();
self.__nkMeta = (p) => {
  if (!metas.has(p)) {
    const url = `file://${p}`;
    metas.set(p, {
      url, filename: p, dirname: pathMod.dirname(p), main: p === processObj.argv[1],
      resolve: (spec) => { const r = resolveSpec(spec, pathMod.dirname(p)); return r.builtin ? `node:${r.builtin}` : (r.url || `file://${r.path}`); },
      env: processObj.env,
    });
  }
  return metas.get(p);
};
self.__nkImport = async (fromPath, spec, _opts) => {
  const s = String(spec);
  const r = resolveSpec(s, pathMod.dirname(fromPath));
  if (r.builtin) { const m = getBuiltin(r.builtin); return { ...m, default: m }; }
  return import(await urlForResolved(r, []));
};
self.__nkBuiltin = (name) => getBuiltin(name);
self.__nkRequireAbs = (p) => loadCjs(p);

function cleanStack(err) {
  if (!err || typeof err !== 'object') return String(err);
  let text = err.stack && String(err.stack).includes(String(err.message)) ? String(err.stack) : `${err.name || 'Error'}: ${err.message}`;
  for (const [url, p] of blobToPath) text = text.split(url).join(p);
  text = text.replace(/file:\/\//g, '');
  // Drop runtime frames.
  return text.split('\n').filter((l) => !/code-runner\/(js-worker|vendor)/.test(l)).join('\n');
}

/* ---------------- globals ---------------- */

function installGlobals() {
  self.global = self;
  self.process = processObj;
  self.Buffer = Buffer;
  self.console = Object.assign(self.console || {}, nodeConsole);
  if (!self.setImmediate) {
    self.setImmediate = (fn, ...args) => setTimeout(fn, 0, ...args);
    self.clearImmediate = (h) => clearTimeout(h);
  }
  self.require = makeRequire(`${cwd}/[repl]`);
}

async function loadLateBuiltins() {
  streamMod = (await import('./vendor/stream.js')).default;
  stringDecoderMod = await import('./vendor/string_decoder.js');
}

/* ---------------- running ---------------- */

let finished = false;
let pendingExit = null;

function finish(code, value) {
  if (finished) return;
  finished = true;
  try { processObj.emit('beforeExit', code); processObj.emit('exit', code); } catch { /* ignore */ }
  post({ type: 'exit', id: runId, code, value });
}

function handleError(err) {
  if (err instanceof ExitSignal) { finish(err.exitCode); return; }
  stderr.write(`${cleanStack(err)}\n`);
  finish(1);
}

self.addEventListener('error', (event) => { event.preventDefault(); handleError(event.error || new Error(event.message)); });
self.addEventListener('unhandledrejection', (event) => {
  event.preventDefault();
  if (processObj.listenerCount('unhandledRejection')) { processObj.emit('unhandledRejection', event.reason); return; }
  handleError(event.reason);
});

/**
 * When a program has nothing left to do, Node exits. A worker cannot see its
 * own event loop, so the host decides: the run reports `idle` after its main
 * module settles, and the host ends it when no output arrives for a moment
 * unless the program keeps timers (we count live timers here).
 */
let liveTimers = 0;
const realSetTimeout = self.setTimeout.bind(self);
const realClearTimeout = self.clearTimeout.bind(self);
const realSetInterval = self.setInterval.bind(self);
const realClearInterval = self.clearInterval.bind(self);
const timeoutIds = new Set();
const intervalIds = new Set();
function wrapTimer(handle) {
  return { _id: handle, ref() { return this; }, unref() { return this; }, hasRef: () => true, refresh() { return this; }, [Symbol.toPrimitive]: () => handle };
}
self.setTimeout = (fn, ms, ...args) => {
  let h;
  h = realSetTimeout(() => { timeoutIds.delete(h); liveTimers = timeoutIds.size + intervalIds.size; if (typeof fn === 'function') fn(...args); checkIdle(); }, ms);
  timeoutIds.add(h); liveTimers = timeoutIds.size + intervalIds.size;
  return wrapTimer(h);
};
self.clearTimeout = (t) => { const h = t && typeof t === 'object' ? t._id : t; timeoutIds.delete(h); liveTimers = timeoutIds.size + intervalIds.size; realClearTimeout(h); checkIdle(); };
self.setInterval = (fn, ms, ...args) => { const h = realSetInterval(fn, ms, ...args); intervalIds.add(h); liveTimers = timeoutIds.size + intervalIds.size; return wrapTimer(h); };
self.clearInterval = (t) => { const h = t && typeof t === 'object' ? t._id : t; intervalIds.delete(h); liveTimers = timeoutIds.size + intervalIds.size; realClearInterval(h); checkIdle(); };

let mainSettled = false;
let keepAlive = false;
function checkIdle() {
  if (!mainSettled || finished || keepAlive) return;
  realSetTimeout(() => {
    if (!finished && liveTimers === 0 && stdin.listenerCount('data') === 0 && stdin.listenerCount('line') === 0) {
      finish(processObj.exitCode || 0);
    }
  }, 30);
}

async function runMain(msg) {
  runId = msg.id;
  const entry = pathMod.resolve(msg.cwd || cwd, msg.path);
  if (!mem.isFile(entry)) {
    const hit = tryFile(entry);
    if (!hit) { stderr.write(`Error: Cannot find module '${entry}'\n`); finish(1); return; }
  }
  const file = tryFile(entry) || entry;
  processObj.argv = ['/usr/local/bin/node', file, ...(msg.argv || [])];
  try {
    const src = decoder.decode(mem.get(file).data);
    if (isEsm(file, src)) {
      const url = await linkEsm(file);
      await import(url);
    } else {
      self.require = makeRequire(file);
      loadCjs(file);
    }
    mainSettled = true;
    checkIdle();
  } catch (err) {
    handleError(err);
  }
}

/* REPL / snippet evaluation. Top-level await and import are supported by
   running the snippet as a tiny ES module that writes its result back. */
let replCounter = 0;
self.__nkRepl = {};
async function evalSnippet(msg) {
  runId = msg.id;
  const code = String(msg.code || '');
  const pseudo = `${cwd}/[eval${++replCounter}].mjs`;
  try {
    await lexer.init;
    let usesModuleSyntax = false;
    try {
      const [imports, exports] = lexer.parse(code);
      usesModuleSyntax = exports.length > 0 || imports.some((i) => i.d === -1 || i.d === -2);
    } catch { usesModuleSyntax = false; }
    let value;
    if (!usesModuleSyntax && !/\bawait\b/.test(code)) {
      // Indirect eval keeps `var`/function declarations between REPL lines.
      value = (0, eval)(code);
    } else {
      mem.writeFile(pseudo, new TextEncoder().encode(
        usesModuleSyntax ? code : `globalThis.__nkRepl[${replCounter}] = await (async () => { return eval(${JSON.stringify(code)}); })();`,
      ), Date.now(), true);
      try {
        const url = await linkEsm(pseudo);
        await import(url);
        value = self.__nkRepl[replCounter];
      } finally {
        mem.remove(pseudo, true);
        esmUrls.delete(pseudo);
      }
    }
    if (value && typeof value.then === 'function') value = await value;
    const shown = value === undefined ? undefined : inspect(value);
    post({ type: 'exit', id: runId, code: 0, value: shown, keep: true });
  } catch (err) {
    if (err instanceof ExitSignal) { finish(err.exitCode); return; }
    stderr.write(`${cleanStack(err)}\n`);
    post({ type: 'exit', id: runId, code: 1, keep: true });
  }
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  switch (msg.type) {
    case 'init': {
      for (const f of msg.files || []) {
        if (f.kind === 'dir') mem.mkdirp(f.path, f.mtime, true);
        else mem.writeFile(f.path, f.data, f.mtime, true);
      }
      cwd = msg.cwd && mem.isDir(msg.cwd) ? msg.cwd : '/home/user';
      Object.assign(processObj.env, msg.env || {});
      installGlobals();
      await loadLateBuiltins();
      await lexer.init;
      post({ type: 'ready' });
      break;
    }
    case 'fs':
      mem.apply(msg.change);
      if (msg.change.path) { esmUrls.delete(msg.change.path); cjsCache.delete(msg.change.path); cjsFacades.delete(msg.change.path); }
      break;
    case 'run':
      finished = false; mainSettled = false; keepAlive = !!msg.keepAlive;
      if (msg.cwd && mem.isDir(msg.cwd)) cwd = msg.cwd;
      await runMain(msg);
      break;
    case 'eval':
      finished = false;
      if (msg.cwd && mem.isDir(msg.cwd)) cwd = msg.cwd;
      await evalSnippet(msg);
      break;
    case 'stdin': {
      const data = String(msg.data);
      stdin.emit('data', data);
      for (const line of data.split('\n').slice(0, -1)) stdin.emit('line', line);
      if (msg.end) stdin.emit('end');
      break;
    }
    default:
      break;
  }
};
