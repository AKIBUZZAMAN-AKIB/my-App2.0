/* POSIX `node:path` (Node's algorithm, condensed). `cwd` is injected by the worker. */
let cwdFn = () => '/';
export function setCwdProvider(fn) { cwdFn = fn; }

function assertPath(p) {
  if (typeof p !== 'string') throw new TypeError(`The "path" argument must be of type string. Received ${typeof p}`);
}

function normalizeString(path, allowAboveRoot) {
  const out = [];
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (allowAboveRoot) out.push('..');
    } else out.push(seg);
  }
  return out.join('/');
}

export function resolve(...args) {
  let resolved = '';
  let absolute = false;
  for (let i = args.length - 1; i >= -1 && !absolute; i--) {
    const p = i >= 0 ? args[i] : cwdFn();
    assertPath(p);
    if (!p) continue;
    resolved = `${p}/${resolved}`;
    absolute = p.charCodeAt(0) === 47;
  }
  resolved = normalizeString(resolved, !absolute);
  return absolute ? `/${resolved}` : (resolved || '.');
}

export function normalize(p) {
  assertPath(p);
  if (!p) return '.';
  const absolute = p.charCodeAt(0) === 47;
  const trailing = p.charCodeAt(p.length - 1) === 47;
  let out = normalizeString(p, !absolute);
  if (!out && !absolute) out = '.';
  if (out && trailing) out += '/';
  return absolute ? `/${out}` : out;
}

export function isAbsolute(p) { assertPath(p); return p.charCodeAt(0) === 47; }

export function join(...args) {
  const parts = args.filter((a) => { assertPath(a); return a.length > 0; });
  return parts.length ? normalize(parts.join('/')) : '.';
}

export function relative(from, to) {
  from = resolve(from); to = resolve(to);
  if (from === to) return '';
  const a = from.split('/').filter(Boolean);
  const b = to.split('/').filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/');
}

export function dirname(p) {
  assertPath(p);
  if (!p) return '.';
  const absolute = p.charCodeAt(0) === 47;
  const trimmed = p.replace(/\/+$/, '');
  if (!trimmed) return '/';
  const idx = trimmed.lastIndexOf('/');
  if (idx === -1) return '.';
  if (idx === 0) return '/';
  const dir = trimmed.slice(0, idx).replace(/\/+$/, '');
  return dir || (absolute ? '/' : '.');
}

export function basename(p, ext) {
  assertPath(p);
  let base = p.replace(/\/+$/, '');
  base = base.slice(base.lastIndexOf('/') + 1);
  if (ext && base.endsWith(ext) && base !== ext) base = base.slice(0, -ext.length);
  return base;
}

export function extname(p) {
  const base = basename(p);
  const idx = base.lastIndexOf('.');
  return idx <= 0 ? '' : base.slice(idx);
}

export function parse(p) {
  const root = p.startsWith('/') ? '/' : '';
  const base = basename(p);
  const ext = extname(p);
  let dir = dirname(p);
  if (dir === '.' && !p.includes('/')) dir = '';
  return { root, dir, base, ext, name: ext ? base.slice(0, -ext.length) : base };
}

export function format(obj) {
  const dir = obj.dir || obj.root || '';
  const base = obj.base || `${obj.name || ''}${obj.ext || ''}`;
  if (!dir) return base;
  return dir === obj.root ? `${dir}${base}` : `${dir}/${base}`;
}

export function toNamespacedPath(p) { return p; }
export function matchesGlob(path, pattern) {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*')}$`);
  return re.test(path);
}

export const sep = '/';
export const delimiter = ':';
const path = { resolve, normalize, isAbsolute, join, relative, dirname, basename, extname, parse, format, toNamespacedPath, matchesGlob, sep, delimiter };
path.posix = path;
path.win32 = path;
export const posix = path;
export const win32 = path;
export default path;
