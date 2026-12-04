/*
 * `node:fs` over the worker's MemFS mirror: sync, callback and promise APIs.
 * Every write goes through MemFS, which streams it to the host page, so the
 * terminal, Python and IndexedDB see it straight away.
 */
import { Buffer } from './vendor/buffer.js';
import { EventEmitter } from './vendor/events.js';
import { MemFS, encoder } from './memfs.js';
import { resolve as resolvePath } from './node-path.js';

function fsError(code, syscall, path, message) {
  const text = {
    ENOENT: 'no such file or directory',
    EEXIST: 'file already exists',
    EISDIR: 'illegal operation on a directory',
    ENOTDIR: 'not a directory',
    ENOTEMPTY: 'directory not empty',
    EBADF: 'bad file descriptor',
    EPERM: 'operation not permitted',
  }[code] || message || code;
  const err = new Error(`${code}: ${text}, ${syscall} '${path}'`);
  err.code = code; err.errno = -1; err.syscall = syscall; err.path = path;
  return err;
}

function toPath(p) {
  if (p instanceof URL) p = p.href;
  if (Buffer.isBuffer(p)) p = p.toString();
  if (typeof p !== 'string') throw new TypeError('The "path" argument must be of type string or an instance of Buffer or URL');
  if (p.startsWith('file://')) p = decodeURIComponent(p.slice(7));
  const abs = resolvePath(p);
  return abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
}

function encodingOf(opts) {
  if (typeof opts === 'string') return opts;
  return opts && opts.encoding ? opts.encoding : null;
}

function toBytes(data, enc) {
  if (typeof data === 'string') return enc && enc !== 'utf8' && enc !== 'utf-8' ? new Uint8Array(Buffer.from(data, enc)) : encoder.encode(data);
  if (data instanceof Uint8Array) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  return encoder.encode(String(data));
}

class Stats {
  constructor(node, path) {
    const t = new Date(node.mtime);
    this.dev = 1; this.ino = hashPath(path); this.mode = node.kind === 'dir' ? 0o40755 : 0o100644;
    this.nlink = 1; this.uid = 1000; this.gid = 1000; this.rdev = 0;
    this.size = node.kind === 'file' ? node.data.byteLength : 4096;
    this.blksize = 4096; this.blocks = Math.ceil(this.size / 512);
    this.atimeMs = this.mtimeMs = this.ctimeMs = this.birthtimeMs = node.mtime;
    this.atime = this.mtime = this.ctime = this.birthtime = t;
    this._kind = node.kind;
  }
  isFile() { return this._kind === 'file'; }
  isDirectory() { return this._kind === 'dir'; }
  isSymbolicLink() { return false; }
  isFIFO() { return false; }
  isSocket() { return false; }
  isBlockDevice() { return false; }
  isCharacterDevice() { return false; }
}

function hashPath(p) {
  let h = 2166136261;
  for (let i = 0; i < p.length; i++) { h ^= p.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

class Dirent {
  constructor(name, kind, parentPath) { this.name = name; this._kind = kind; this.parentPath = parentPath; this.path = parentPath; }
  isFile() { return this._kind === 'file'; }
  isDirectory() { return this._kind === 'dir'; }
  isSymbolicLink() { return false; }
  isFIFO() { return false; }
  isSocket() { return false; }
  isBlockDevice() { return false; }
  isCharacterDevice() { return false; }
}

export function createFs(mem) {
  const fds = new Map();
  let nextFd = 10;

  function node(p, syscall) {
    const n = mem.get(p);
    if (!n) throw fsError('ENOENT', syscall, p);
    return n;
  }

  const sync = {
    existsSync(p) { try { return mem.has(toPath(p)); } catch { return false; } },
    accessSync(p) { const q = toPath(p); node(q, 'access'); },
    statSync(p, opts) {
      const q = toPath(p);
      const n = mem.get(q);
      if (!n) { if (opts && opts.throwIfNoEntry === false) return undefined; throw fsError('ENOENT', 'stat', q); }
      return new Stats(n, q);
    },
    lstatSync(p, opts) { return sync.statSync(p, opts); },
    readFileSync(p, opts) {
      if (typeof p === 'number') { const fd = fds.get(p); if (!fd) throw fsError('EBADF', 'read', String(p)); p = fd.path; }
      const q = toPath(p);
      const n = node(q, 'open');
      if (n.kind === 'dir') throw fsError('EISDIR', 'read', q);
      const enc = encodingOf(opts);
      const buf = Buffer.from(n.data.buffer, n.data.byteOffset, n.data.byteLength);
      return enc ? buf.toString(enc) : Buffer.from(buf);
    },
    writeFileSync(p, data, opts) {
      if (typeof p === 'number') { const fd = fds.get(p); if (!fd) throw fsError('EBADF', 'write', String(p)); p = fd.path; }
      const q = toPath(p);
      const parent = MemFS.parent(q);
      if (parent && !mem.isDir(parent)) throw fsError(mem.has(parent) ? 'ENOTDIR' : 'ENOENT', 'open', q);
      const flag = opts && typeof opts === 'object' ? opts.flag : undefined;
      let bytes = toBytes(data, encodingOf(opts));
      if (flag && flag.startsWith('a') && mem.isFile(q)) bytes = concat(mem.get(q).data, bytes);
      if (flag === 'wx' && mem.has(q)) throw fsError('EEXIST', 'open', q);
      mem.writeFile(q, bytes);
    },
    appendFileSync(p, data, opts) {
      const q = toPath(p);
      const prev = mem.isFile(q) ? mem.get(q).data : new Uint8Array(0);
      const parent = MemFS.parent(q);
      if (parent && !mem.isDir(parent)) throw fsError('ENOENT', 'open', q);
      mem.writeFile(q, concat(prev, toBytes(data, encodingOf(opts))));
    },
    mkdirSync(p, opts) {
      const q = toPath(p);
      const recursive = typeof opts === 'object' && opts && opts.recursive;
      if (mem.has(q)) { if (recursive && mem.isDir(q)) return undefined; throw fsError('EEXIST', 'mkdir', q); }
      const parent = MemFS.parent(q);
      if (!recursive && parent && !mem.isDir(parent)) throw fsError('ENOENT', 'mkdir', q);
      if (!mem.mkdirp(q)) throw fsError('ENOTDIR', 'mkdir', q);
      return recursive ? q : undefined;
    },
    mkdtempSync(prefix) {
      const q = `${prefix}${Math.random().toString(36).slice(2, 8)}`;
      sync.mkdirSync(q, { recursive: true });
      return q;
    },
    readdirSync(p, opts) {
      const q = toPath(p);
      const n = node(q, 'scandir');
      if (n.kind !== 'dir') throw fsError('ENOTDIR', 'scandir', q);
      const recursive = opts && typeof opts === 'object' && opts.recursive;
      const names = [];
      const visit = (dir, rel) => {
        for (const name of mem.list(dir)) {
          const full = dir === '/' ? `/${name}` : `${dir}/${name}`;
          const relName = rel ? `${rel}/${name}` : name;
          names.push({ name: relName, kind: mem.get(full).kind, parent: dir, base: name });
          if (recursive && mem.isDir(full)) visit(full, relName);
        }
      };
      visit(q, '');
      if (opts && typeof opts === 'object' && opts.withFileTypes) return names.map((e) => new Dirent(e.base, e.kind, e.parent));
      return names.map((e) => e.name);
    },
    rmSync(p, opts = {}) {
      const q = toPath(p);
      if (!mem.has(q)) { if (opts.force) return; throw fsError('ENOENT', 'rm', q); }
      if (mem.isDir(q) && !opts.recursive) throw Object.assign(fsError('EISDIR', 'rm', q), { code: 'ERR_FS_EISDIR' });
      mem.remove(q);
    },
    rmdirSync(p, opts = {}) {
      const q = toPath(p);
      const n = node(q, 'rmdir');
      if (n.kind !== 'dir') throw fsError('ENOTDIR', 'rmdir', q);
      if (mem.list(q).length && !opts.recursive) throw fsError('ENOTEMPTY', 'rmdir', q);
      mem.remove(q);
    },
    unlinkSync(p) {
      const q = toPath(p);
      const n = node(q, 'unlink');
      if (n.kind === 'dir') throw fsError('EPERM', 'unlink', q);
      mem.remove(q);
    },
    renameSync(a, b) {
      const from = toPath(a); const to = toPath(b);
      node(from, 'rename');
      if (mem.has(to)) mem.remove(to);
      mem.rename(from, to);
    },
    copyFileSync(a, b) {
      const from = toPath(a); const to = toPath(b);
      const n = node(from, 'copyfile');
      if (n.kind === 'dir') throw fsError('EISDIR', 'copyfile', from);
      mem.writeFile(to, new Uint8Array(n.data));
    },
    cpSync(a, b, opts = {}) {
      const from = toPath(a); const to = toPath(b);
      const n = node(from, 'cp');
      if (n.kind === 'file') { mem.writeFile(to, new Uint8Array(n.data)); return; }
      if (!opts.recursive) throw Object.assign(fsError('EISDIR', 'cp', from), { code: 'ERR_FS_EISDIR' });
      mem.mkdirp(to);
      for (const name of mem.list(from)) sync.cpSync(`${from}/${name}`, `${to}/${name}`, opts);
    },
    realpathSync(p) { const q = toPath(p); node(q, 'realpath'); return q; },
    readlinkSync(p) { throw fsError('EINVAL', 'readlink', toPath(p), 'invalid argument'); },
    symlinkSync(target, p) { sync.copyFileSync(target, p); },
    linkSync(target, p) { sync.copyFileSync(target, p); },
    chmodSync() {}, chownSync() {}, lchownSync() {}, fchmodSync() {}, fsyncSync() {}, fdatasyncSync() {},
    utimesSync(p, _a, m) {
      const q = toPath(p); const n = node(q, 'utime');
      if (n.kind === 'file') mem.writeFile(q, n.data, typeof m === 'number' ? m * 1000 : +m);
    },
    truncateSync(p, len = 0) {
      const q = toPath(p); const n = node(q, 'open');
      const next = new Uint8Array(len); next.set(n.data.subarray(0, len)); mem.writeFile(q, next);
    },
    openSync(p, flags = 'r') {
      const q = toPath(p);
      if (flags.startsWith('r') && !mem.has(q)) throw fsError('ENOENT', 'open', q);
      if (flags.startsWith('w')) mem.writeFile(q, new Uint8Array(0));
      if (flags.startsWith('a') && !mem.has(q)) mem.writeFile(q, new Uint8Array(0));
      const fd = nextFd++;
      fds.set(fd, { path: q, pos: flags.startsWith('a') ? mem.get(q).data.byteLength : 0 });
      return fd;
    },
    closeSync(fd) { fds.delete(fd); },
    fstatSync(fd) { const f = fds.get(fd); if (!f) throw fsError('EBADF', 'fstat', String(fd)); return sync.statSync(f.path); },
    writeSync(fd, data, offOrPos, lenOrEnc, position) {
      if (fd === 1 || fd === 2) { (fd === 1 ? globalThis.process.stdout : globalThis.process.stderr).write(typeof data === 'string' ? data : Buffer.from(data).toString()); return data.length; }
      const f = fds.get(fd); if (!f) throw fsError('EBADF', 'write', String(fd));
      let bytes;
      if (typeof data === 'string') { bytes = toBytes(data, typeof lenOrEnc === 'string' ? lenOrEnc : undefined); if (typeof offOrPos === 'number') f.pos = offOrPos; }
      else {
        const off = typeof offOrPos === 'number' ? offOrPos : 0;
        const len = typeof lenOrEnc === 'number' ? lenOrEnc : data.byteLength - off;
        bytes = new Uint8Array(data.buffer, data.byteOffset + off, len);
        if (typeof position === 'number') f.pos = position;
      }
      const prev = mem.get(f.path).data;
      const size = Math.max(prev.byteLength, f.pos + bytes.byteLength);
      const next = new Uint8Array(size); next.set(prev); next.set(bytes, f.pos);
      f.pos += bytes.byteLength;
      mem.writeFile(f.path, next);
      return bytes.byteLength;
    },
    readSync(fd, buffer, offset = 0, length = buffer.byteLength - offset, position = null) {
      if (typeof offset === 'object' && offset) ({ offset = 0, length = buffer.byteLength, position = null } = offset);
      const f = fds.get(fd); if (!f) throw fsError('EBADF', 'read', String(fd));
      const data = mem.get(f.path).data;
      const start = typeof position === 'number' ? position : f.pos;
      const chunk = data.subarray(start, start + length);
      buffer.set(chunk, offset);
      if (typeof position !== 'number') f.pos += chunk.byteLength;
      return chunk.byteLength;
    },
    opendirSync(p) {
      const entries = sync.readdirSync(p, { withFileTypes: true });
      let i = 0;
      return {
        path: toPath(p),
        readSync: () => entries[i++] || null,
        read: async () => entries[i++] || null,
        closeSync() {}, close: async () => {},
        async *[Symbol.asyncIterator]() { for (const e of entries) yield e; },
      };
    },
    watch() { const w = new EventEmitter(); w.close = () => {}; return w; },
    watchFile() {}, unwatchFile() {},
  };

  // Promise API.
  const promises = {};
  for (const [name, fn] of Object.entries(sync)) {
    if (!name.endsWith('Sync')) continue;
    const base = name.slice(0, -4);
    promises[base] = async (...args) => fn(...args);
  }
  promises.access = async (p) => sync.accessSync(p);
  promises.open = async (p, flags) => {
    const fd = sync.openSync(p, flags);
    return {
      fd,
      readFile: async (o) => sync.readFileSync(fds.get(fd).path, o),
      writeFile: async (d, o) => sync.writeFileSync(fds.get(fd).path, d, o),
      write: async (d, ...rest) => ({ bytesWritten: sync.writeSync(fd, d, ...rest) }),
      read: async (b, o, l, pos) => ({ bytesRead: sync.readSync(fd, b, o, l, pos), buffer: b }),
      stat: async () => sync.fstatSync(fd),
      close: async () => sync.closeSync(fd),
      [Symbol.asyncDispose]: async () => sync.closeSync(fd),
    };
  };
  promises.opendir = async (p) => sync.opendirSync(p);
  promises.constants = constants;

  // Callback API.
  const callbacks = {};
  for (const [name, fn] of Object.entries(sync)) {
    if (!name.endsWith('Sync')) continue;
    const base = name.slice(0, -4);
    callbacks[base] = (...args) => {
      const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
      let result; let error = null;
      try { result = fn(...args); } catch (e) { error = e; }
      if (cb) queueMicrotask(() => (base === 'exists' ? cb(result) : cb(error, result)));
    };
  }

  function createWriteStream(p, opts = {}) {
    const q = toPath(p);
    const stream = new EventEmitter();
    const parts = [];
    if (opts.flags && opts.flags.startsWith('a') && mem.isFile(q)) parts.push(mem.get(q).data);
    mem.writeFile(q, concat(...parts));
    stream.path = q; stream.bytesWritten = 0; stream.writable = true;
    stream.write = (chunk, enc, cb) => {
      if (typeof enc === 'function') { cb = enc; enc = undefined; }
      const bytes = toBytes(chunk, enc);
      parts.push(bytes); stream.bytesWritten += bytes.byteLength;
      mem.writeFile(q, concat(...parts));
      if (cb) queueMicrotask(cb);
      return true;
    };
    stream.end = (chunk, enc, cb) => {
      if (typeof chunk === 'function') { cb = chunk; chunk = undefined; }
      if (chunk !== undefined && chunk !== null) stream.write(chunk, enc);
      stream.writable = false;
      queueMicrotask(() => { stream.emit('finish'); stream.emit('close'); if (cb) cb(); });
      return stream;
    };
    stream.close = (cb) => stream.end(cb);
    stream.destroy = () => { stream.writable = false; stream.emit('close'); return stream; };
    stream.cork = () => {}; stream.uncork = () => {};
    queueMicrotask(() => stream.emit('open', 3));
    return stream;
  }

  function createReadStream(p, opts = {}) {
    const q = toPath(p);
    const stream = new EventEmitter();
    stream.path = q; stream.readable = true;
    const enc = encodingOf(opts);
    stream.setEncoding = (e) => { stream._enc = e; return stream; };
    stream.pipe = (dest) => {
      stream.on('data', (c) => dest.write(c));
      stream.on('end', () => { if (dest.end && dest !== globalThis.process.stdout && dest !== globalThis.process.stderr) dest.end(); });
      return dest;
    };
    stream[Symbol.asyncIterator] = async function* () {
      const data = sync.readFileSync(q);
      yield (stream._enc || enc) ? data.toString(stream._enc || enc) : data;
    };
    stream.destroy = () => { stream.readable = false; return stream; };
    setTimeout(() => {
      try {
        const data = sync.readFileSync(q);
        const e = stream._enc || enc;
        stream.emit('open', 3);
        stream.emit('data', e ? data.toString(e) : data);
        stream.emit('end');
        stream.emit('close');
      } catch (error) { stream.emit('error', error); }
    }, 0);
    return stream;
  }

  const fs = {
    ...sync,
    ...callbacks,
    promises,
    constants,
    Stats,
    Dirent,
    createWriteStream,
    createReadStream,
    F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1,
  };
  fs.exists = (p, cb) => queueMicrotask(() => cb(sync.existsSync(p)));
  return fs;
}

export const constants = {
  F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1,
  O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024,
  S_IFMT: 61440, S_IFREG: 32768, S_IFDIR: 16384, COPYFILE_EXCL: 1,
};

function concat(...parts) {
  let size = 0;
  for (const p of parts) size += p.byteLength;
  const out = new Uint8Array(size);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}
