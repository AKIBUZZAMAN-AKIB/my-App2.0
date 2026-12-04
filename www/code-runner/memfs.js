/*
 * In-memory file tree used by the host page and by the JS worker.
 *
 * Paths are absolute POSIX strings. Directories are explicit entries so empty
 * folders survive. Every mutation can be observed with `onChange` (the worker
 * streams them to the host; the host persists them and fans them out).
 */
export class MemFS {
  constructor() {
    /** @type {Map<string, {kind:'file'|'dir', data?:Uint8Array, mtime:number}>} */
    this.nodes = new Map();
    /** @type {Map<string, Set<string>>} */
    this.children = new Map();
    this.onChange = null;
    this.nodes.set('/', { kind: 'dir', mtime: Date.now() });
    this.children.set('/', new Set());
  }

  static parent(p) {
    if (p === '/') return null;
    const i = p.lastIndexOf('/');
    return i <= 0 ? '/' : p.slice(0, i);
  }

  static base(p) { return p.slice(p.lastIndexOf('/') + 1); }

  get(p) { return this.nodes.get(p); }
  has(p) { return this.nodes.has(p); }
  isDir(p) { const n = this.nodes.get(p); return !!n && n.kind === 'dir'; }
  isFile(p) { const n = this.nodes.get(p); return !!n && n.kind === 'file'; }

  list(p) {
    const set = this.children.get(p);
    return set ? [...set].sort() : [];
  }

  /** Creates the directory and its parents. Returns false if a file is in the way. */
  mkdirp(p, mtime = Date.now(), silent = false) {
    if (this.isDir(p)) return true;
    if (this.isFile(p)) return false;
    const parent = MemFS.parent(p);
    if (parent && !this.mkdirp(parent, mtime, silent)) return false;
    this.nodes.set(p, { kind: 'dir', mtime });
    this.children.set(p, new Set());
    if (parent) this.children.get(parent).add(MemFS.base(p));
    if (!silent && this.onChange) this.onChange({ op: 'mkdir', path: p, mtime });
    return true;
  }

  writeFile(p, data, mtime = Date.now(), silent = false) {
    const parent = MemFS.parent(p);
    if (parent && !this.mkdirp(parent, mtime, silent)) throw Object.assign(new Error(`ENOTDIR: not a directory, open '${p}'`), { code: 'ENOTDIR' });
    if (this.isDir(p)) throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${p}'`), { code: 'EISDIR' });
    this.nodes.set(p, { kind: 'file', data, mtime });
    if (parent) this.children.get(parent).add(MemFS.base(p));
    if (!silent && this.onChange) this.onChange({ op: 'write', path: p, data, mtime });
  }

  /** Removes a file, or a directory with everything under it. */
  remove(p, silent = false) {
    const node = this.nodes.get(p);
    if (!node || p === '/') return [];
    const removed = [];
    const walk = (q) => {
      const n = this.nodes.get(q);
      if (!n) return;
      if (n.kind === 'dir') {
        for (const name of this.children.get(q) || []) walk(q === '/' ? `/${name}` : `${q}/${name}`);
        this.children.delete(q);
      }
      this.nodes.delete(q);
      removed.push(q);
    };
    walk(p);
    const parent = MemFS.parent(p);
    if (parent && this.children.get(parent)) this.children.get(parent).delete(MemFS.base(p));
    if (!silent && this.onChange) this.onChange({ op: 'rm', path: p });
    return removed;
  }

  rename(from, to) {
    const node = this.nodes.get(from);
    if (!node) return false;
    if (node.kind === 'file') {
      this.writeFile(to, node.data, Date.now());
      this.remove(from);
      return true;
    }
    this.mkdirp(to);
    for (const name of this.list(from)) this.rename(`${from}/${name}`, `${to}/${name}`);
    this.remove(from);
    return true;
  }

  /** Every file path under `root` (inclusive), depth first. */
  walkFiles(root = '/') {
    const out = [];
    const visit = (q) => {
      const n = this.nodes.get(q);
      if (!n) return;
      if (n.kind === 'file') { out.push(q); return; }
      for (const name of this.list(q)) visit(q === '/' ? `/${name}` : `${q}/${name}`);
    };
    visit(root);
    return out;
  }

  /** Applies a change record coming from elsewhere without re-announcing it. */
  apply(change) {
    if (change.op === 'write') this.writeFile(change.path, change.data, change.mtime, true);
    else if (change.op === 'mkdir') this.mkdirp(change.path, change.mtime, true);
    else if (change.op === 'rm') this.remove(change.path, true);
  }
}

export const encoder = new TextEncoder();
export const decoder = new TextDecoder('utf-8');
