/*
 * Minimal npm client for the in-app runtime: resolves versions from the npm
 * registry, downloads tarballs (through the offline cache), unpacks them into
 * node_modules and installs dependencies. Pure-JS packages work; native addons
 * (node-gyp, .node files) and install scripts do not run.
 */
import { gunzipSync } from './vendor/fflate.js';
import { cachedFetch } from './idb.js';
import { decoder, encoder } from './memfs.js';

const REGISTRY = 'https://registry.npmjs.org';

/* ---------- semver (enough for real-world ranges) ---------- */
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(String(v).trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}
function cmpPre(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const na = /^\d+$/.test(a[i]); const nb = /^\d+$/.test(b[i]);
    if (na && nb && +a[i] !== +b[i]) return +a[i] - +b[i];
    if (na !== nb) return na ? -1 : 1;
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}
export function compare(a, b) {
  const x = typeof a === 'string' ? parseVersion(a) : a;
  const y = typeof b === 'string' ? parseVersion(b) : b;
  return (x.major - y.major) || (x.minor - y.minor) || (x.patch - y.patch) || cmpPre(x.pre, y.pre);
}

function partial(str) {
  const parts = str.replace(/^v/, '').split('.');
  const nums = parts.map((p) => (p === 'x' || p === 'X' || p === '*' || p === '' ? null : p));
  const pre = nums[2] && nums[2].includes('-') ? nums[2].split('-').slice(1).join('-').split('.') : [];
  if (nums[2]) nums[2] = nums[2].split('-')[0];
  return { major: nums[0] == null ? null : +nums[0], minor: nums[1] == null ? null : +nums[1], patch: nums[2] == null ? null : +nums[2], pre };
}
const V = (M, m, p, pre = []) => ({ major: M, minor: m, patch: p, pre });

/** Turns one comparator set ("^1.2.0", ">=1 <2", "1.x", "1.2.3 - 1.4") into [op, version] tests. */
function comparators(set) {
  const out = [];
  const hyphen = /^\s*([^\s]+)\s+-\s+([^\s]+)\s*$/.exec(set);
  if (hyphen) {
    const a = partial(hyphen[1]); const b = partial(hyphen[2]);
    out.push(['>=', V(a.major || 0, a.minor || 0, a.patch || 0, a.pre)]);
    if (b.minor == null) out.push(['<', V(b.major + 1, 0, 0, ['0'])]);
    else if (b.patch == null) out.push(['<', V(b.major, b.minor + 1, 0, ['0'])]);
    else out.push(['<=', V(b.major, b.minor, b.patch, b.pre)]);
    return out;
  }
  for (const raw of set.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(\^|~>?|>=|<=|>|<|=)?\s*(.*)$/.exec(raw);
    const op = m[1] || '';
    const p = partial(m[2] || '*');
    if (p.major == null) { out.push(['>=', V(0, 0, 0)]); continue; }
    if (op === '^') {
      const lo = V(p.major, p.minor || 0, p.patch || 0, p.pre);
      let hi;
      if (p.major > 0 || p.minor == null) hi = V(p.major + 1, 0, 0, ['0']);
      else if (p.minor > 0 || p.patch == null) hi = V(0, p.minor + 1, 0, ['0']);
      else hi = V(0, 0, p.patch + 1, ['0']);
      out.push(['>=', lo], ['<', hi]);
    } else if (op === '~' || op === '~>') {
      out.push(['>=', V(p.major, p.minor || 0, p.patch || 0, p.pre)]);
      out.push(['<', p.minor == null ? V(p.major + 1, 0, 0, ['0']) : V(p.major, p.minor + 1, 0, ['0'])]);
    } else if (op === '' || op === '=') {
      if (p.minor == null) out.push(['>=', V(p.major, 0, 0)], ['<', V(p.major + 1, 0, 0, ['0'])]);
      else if (p.patch == null) out.push(['>=', V(p.major, p.minor, 0)], ['<', V(p.major, p.minor + 1, 0, ['0'])]);
      else out.push(['=', V(p.major, p.minor, p.patch, p.pre)]);
    } else {
      const full = V(p.major, p.minor || 0, p.patch || 0, p.pre);
      if (op === '>' && p.minor == null) out.push(['>=', V(p.major + 1, 0, 0)]);
      else if (op === '>' && p.patch == null) out.push(['>=', V(p.major, p.minor + 1, 0)]);
      else if (op === '<=' && p.minor == null) out.push(['<', V(p.major + 1, 0, 0, ['0'])]);
      else if (op === '<=' && p.patch == null) out.push(['<', V(p.major, p.minor + 1, 0, ['0'])]);
      else out.push([op, full]);
    }
  }
  return out;
}

export function satisfies(version, range) {
  const v = parseVersion(version);
  if (!v) return false;
  const r = String(range || '*').trim();
  if (r === '' || r === '*' || r === 'latest' || r === 'x') return v.pre.length === 0;
  return r.split('||').some((set) => {
    const tests = comparators(set);
    if (v.pre.length && !tests.some(([, c]) => c.pre.length && c.major === v.major && c.minor === v.minor && c.patch === v.patch)) return false;
    return tests.every(([op, c]) => {
      const d = compare(v, c);
      return op === '>=' ? d >= 0 : op === '<=' ? d <= 0 : op === '>' ? d > 0 : op === '<' ? d < 0 : d === 0;
    });
  });
}

export function maxSatisfying(versions, range) {
  let best = null;
  for (const v of versions) if (satisfies(v, range) && (!best || compare(v, best) > 0)) best = v;
  return best;
}

/* ---------- tar ---------- */
function readString(buf, off, len) {
  let end = off;
  while (end < off + len && buf[end] !== 0) end++;
  return decoder.decode(buf.subarray(off, end));
}
export function untar(bytes) {
  const files = [];
  let off = 0;
  let longName = null;
  let paxPath = null;
  while (off + 512 <= bytes.length) {
    const name = readString(bytes, off, 100);
    if (!name && bytes[off] === 0) break;
    const size = parseInt(readString(bytes, off + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(bytes[off + 156] || 48);
    const prefix = readString(bytes, off + 345, 155);
    const dataStart = off + 512;
    const data = bytes.subarray(dataStart, dataStart + size);
    let path = longName || paxPath || (prefix ? `${prefix}/${name}` : name);
    longName = null; paxPath = null;
    if (type === 'L') longName = readString(data, 0, size);
    else if (type === 'x') {
      const m = /\d+ path=([^\n]+)\n/.exec(decoder.decode(data));
      if (m) paxPath = m[1];
    } else if (type === '0' || type === '\0' || type === '7') {
      files.push({ path, data: new Uint8Array(data) });
    }
    off = dataStart + Math.ceil(size / 512) * 512;
    path = null;
  }
  return files;
}

/* ---------- installer ---------- */
const packuments = new Map();
async function packument(name, log) {
  if (packuments.has(name)) return packuments.get(name);
  const url = `${REGISTRY}/${name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name)}`;
  let res;
  try {
    res = await fetch(url, { headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' } });
  } catch (e) {
    // Offline: fall back to what an earlier install cached.
    const cached = localStorage.getItem(`nk-npm:${name}`);
    if (cached) { const doc = JSON.parse(cached); packuments.set(name, doc); return doc; }
    throw new Error(`network error fetching ${name}: ${e.message}`);
  }
  if (res.status === 404) throw new Error(`404 Not Found - '${name}' is not in the npm registry.`);
  if (!res.ok) throw new Error(`registry error ${res.status} for ${name}`);
  const doc = await res.json();
  packuments.set(name, doc);
  try {
    // Keep a slim copy for offline reinstalls.
    const slim = { name: doc.name, 'dist-tags': doc['dist-tags'], versions: {} };
    const latest = doc['dist-tags'] && doc['dist-tags'].latest;
    for (const [v, meta] of Object.entries(doc.versions || {})) {
      if (v === latest || Object.keys(slim.versions).length < 30) slim.versions[v] = { dependencies: meta.dependencies, dist: { tarball: meta.dist.tarball } };
    }
    localStorage.setItem(`nk-npm:${name}`, JSON.stringify(slim));
  } catch { /* quota */ }
  if (log) log(`\x1b[2mfetched ${name}\x1b[0m\n`);
  return doc;
}

function pickVersion(doc, range) {
  const tags = doc['dist-tags'] || {};
  if (!range || range === 'latest' || range === '*' || range === '') return tags.latest;
  if (tags[range]) return tags[range];
  const versions = Object.keys(doc.versions || {});
  if (versions.includes(range)) return range;
  if (tags.latest && satisfies(tags.latest, range)) return tags.latest;
  return maxSatisfying(versions, range);
}

export function parseSpec(spec) {
  let name = spec; let range = 'latest';
  const at = spec.lastIndexOf('@');
  if (at > 0) { name = spec.slice(0, at); range = spec.slice(at + 1) || 'latest'; }
  if (name.startsWith('npm:')) name = name.slice(4);
  return { name, range };
}

/**
 * Installs `specs` into `${projectDir}/node_modules`.
 * @param {import('./memfs.js').MemFS} mem
 */
export async function npmInstall(mem, projectDir, specs, { log = () => {}, save = true, dev = false, signal } = {}) {
  const root = projectDir === '/' ? '' : projectDir;
  const pkgPath = `${root}/package.json`;
  let pkgJson = null;
  if (mem.isFile(pkgPath)) { try { pkgJson = JSON.parse(decoder.decode(mem.get(pkgPath).data)); } catch { pkgJson = null; } }
  let requested = specs.map(parseSpec);
  if (!requested.length) {
    if (!pkgJson) throw new Error('No package.json here. Run `npm init -y` or `npm install <package>`.');
    requested = Object.entries({ ...(pkgJson.dependencies || {}), ...(pkgJson.devDependencies || {}) }).map(([name, range]) => ({ name, range }));
    save = false;
  }
  const installed = new Map(); // installDir -> version
  let count = 0;
  const warnings = [];

  async function install(name, range, parentDir) {
    if (signal && signal.aborted) throw new Error('npm install cancelled');
    if (/^(file:|link:|git\+|git:|github:|https?:)/.test(range) || range.includes('/')) {
      warnings.push(`skipped ${name}@${range} (only registry packages are supported)`);
      return null;
    }
    // Already satisfied at the top level or in the parent chain?
    const topDir = `${root}/node_modules/${name}`;
    for (const dir of [parentDir ? `${parentDir}/node_modules/${name}` : null, topDir].filter(Boolean)) {
      const v = installed.get(dir) || readInstalledVersion(mem, dir);
      if (v && satisfies(v, range === 'latest' ? '*' : range)) return { version: v, dir };
    }
    const doc = await packument(name, log);
    const version = pickVersion(doc, range);
    if (!version || !doc.versions[version]) throw new Error(`No version of ${name} matches "${range}"`);
    const meta = doc.versions[version];
    const existingTop = installed.get(topDir) || readInstalledVersion(mem, topDir);
    const dir = !existingTop || existingTop === version ? topDir : `${parentDir}/node_modules/${name}`;
    if (installed.get(dir) === version) return { version, dir };
    installed.set(dir, version);
    const res = await cachedFetch(meta.dist.tarball);
    if (!res.ok) throw new Error(`Could not download ${name}@${version} (HTTP ${res.status})`);
    const files = untar(gunzipSync(new Uint8Array(await res.arrayBuffer())));
    if (mem.has(dir)) mem.remove(dir);
    mem.mkdirp(dir);
    for (const f of files) {
      const rel = f.path.split('/').slice(1).join('/'); // strip "package/"
      if (!rel) continue;
      mem.writeFile(`${dir}/${rel}`, f.data);
    }
    count++;
    log(`\x1b[32m+\x1b[0m ${name}@${version}\n`);
    if (meta.scripts && (meta.scripts.install || meta.scripts.postinstall || meta.scripts.preinstall)) {
      warnings.push(`${name}: install scripts are not run in the app`);
    }
    if (meta.gypfile || files.some((f) => f.path.endsWith('.node') || f.path.endsWith('binding.gyp'))) {
      warnings.push(`${name}: has a native addon, which cannot load here`);
    }
    const deps = { ...(meta.dependencies || {}) };
    for (const [dep, depRange] of Object.entries(meta.optionalDependencies || {})) deps[dep] = depRange;
    for (const [dep, depRange] of Object.entries(deps)) {
      try {
        await install(dep, depRange, dir);
      } catch (e) {
        if (meta.optionalDependencies && dep in meta.optionalDependencies) continue;
        throw e;
      }
    }
    // Peer deps: install when missing (npm 7+ behaviour).
    for (const [dep, depRange] of Object.entries(meta.peerDependencies || {})) {
      const optional = meta.peerDependenciesMeta && meta.peerDependenciesMeta[dep] && meta.peerDependenciesMeta[dep].optional;
      if (optional) continue;
      if (!readInstalledVersion(mem, `${root}/node_modules/${dep}`)) {
        try { await install(dep, depRange, dir); } catch (e) { warnings.push(`peer ${dep}: ${e.message}`); }
      }
    }
    return { version, dir };
  }

  const results = [];
  for (const { name, range } of requested) {
    const r = await install(name, range, '');
    if (r) results.push({ name, version: r.version, range });
  }
  if (save && results.length) {
    pkgJson = pkgJson || { name: projectDir.split('/').pop() || 'app', version: '1.0.0', type: 'module' };
    const key = dev ? 'devDependencies' : 'dependencies';
    pkgJson[key] = pkgJson[key] || {};
    for (const r of results) pkgJson[key][r.name] = r.range === 'latest' ? `^${r.version}` : r.range;
    mem.writeFile(pkgPath, encoder.encode(`${JSON.stringify(pkgJson, null, 2)}\n`));
  }
  return { added: count, results, warnings };
}

export function readInstalledVersion(mem, dir) {
  const p = `${dir}/package.json`;
  if (!mem.isFile(p)) return null;
  try { return JSON.parse(decoder.decode(mem.get(p).data)).version || null; } catch { return null; }
}

/** Finds the JS file for a package's bin (for `npx` and `npm run`). */
export function findBin(mem, projectDir, command) {
  const root = projectDir === '/' ? '' : projectDir;
  const nm = `${root}/node_modules`;
  if (!mem.isDir(nm)) return null;
  const candidates = [];
  for (const name of mem.list(nm)) {
    if (name.startsWith('@')) for (const sub of mem.list(`${nm}/${name}`)) candidates.push(`${name}/${sub}`);
    else candidates.push(name);
  }
  for (const name of [command, ...candidates]) {
    const dir = `${nm}/${name}`;
    if (!mem.isFile(`${dir}/package.json`)) continue;
    let pkg;
    try { pkg = JSON.parse(decoder.decode(mem.get(`${dir}/package.json`).data)); } catch { continue; }
    if (!pkg.bin) continue;
    if (typeof pkg.bin === 'string' && (name === command || name.split('/').pop() === command)) return `${dir}/${pkg.bin.replace(/^\.\//, '')}`;
    if (typeof pkg.bin === 'object' && pkg.bin[command]) return `${dir}/${pkg.bin[command].replace(/^\.\//, '')}`;
  }
  return null;
}
