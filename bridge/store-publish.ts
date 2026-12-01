/*
 * Store publishing: one catalogue and one publish path for the four kinds of thing the Store
 * handles. See docs/STORE-PUBLISHING.md.
 *
 *   category          lands in                                  backed by
 *   app-home-widget   the app's own Home screen (www/home.html)  Home layout, widget type "html"
 *   phone-mini-ui     a phone overlay (surface "floating") or    UI artifact kind floating-ui /
 *                     an in-app mounted frame (surface "inline")  mini-ui (host owner)
 *   phone-widget      the Android home screen                    UI artifact kind home-widget
 *                                                                (host owner, slot + pin)
 *   mini-app          App Browser                                App Browser package install
 *
 * Why this exists: the Store used to list only App Browser packages and the three UI artifact
 * kinds, one owner at a time inside a single Promise.all, so one unreadable owner hid every
 * artifact, and the app's own Home widgets, the native (APK-declared) phone widgets and the
 * built-in pages were never listed at all. Publishing had no category check, no version rule and
 * no duplicate check: a mini app without an id got a new generated id on every upload, and an
 * artifact id silently overwrote whatever had that id.
 *
 * Everything that touches the device is injected (StorePublisherDeps), so the rules here are unit
 * tested without a WebView (tests/store-publish.test.ts).
 */
import { unzipSync } from 'fflate';
import { HOME_MAX_WIDGETS, normalizeWidget, parseHomeLayout, type HomeLayout, type HomeStore } from './home-layout';

export const STORE_CATEGORIES = ['app-home-widget', 'phone-mini-ui', 'phone-widget', 'mini-app'] as const;
export type StoreCategory = typeof STORE_CATEGORIES[number];
export const STORE_CATEGORY_LABEL: Record<StoreCategory, string> = {
  'app-home-widget': 'App home widget',
  'phone-mini-ui': 'Phone mini UI',
  'phone-widget': 'Phone widget',
  'mini-app': 'Mini app',
};
export const STORE_MANIFEST_FILE = 'nativekit.store.json';
export const MINI_APP_MANIFEST_FILE = 'nativekit.manifest.json';
export const AGENT_MANIFEST = 'nativekit.agent.json';
export const STORE_REGISTRY_KEY = 'myapp.store.registry.v1';
export const STORE_HOME_ID_PREFIX = 'store-';
export const HOST_OWNER_ID = 'dev.nativekit.shell';

/** HTML byte limits per target (artifact limits from native-object-store; Home config is 24 000 chars). */
export const STORE_HTML_LIMITS = {
  'app-home-widget': 20_000,
  'phone-widget': 256 * 1024,
  floating: 256 * 1024,
  inline: 512 * 1024,
} as const;
const HOME_CONFIG_MAX = 24_000;
const ARTIFACT_ID_RE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const APP_ID_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/;
const VERSION_RE = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const WIDGET_EXTRA_FILES = new Set(['README.md', 'readme.md', 'icon.png', 'icon.svg']);
/** Category-specific manifest fields: one that belongs to another category is a mismatch. */
const CATEGORY_FIELDS: Record<Exclude<StoreCategory, 'mini-app'>, string[]> = {
  'app-home-widget': ['size'],
  'phone-mini-ui': ['surface'],
  'phone-widget': ['widthPx', 'heightPx'],
};
const MINI_APP_ONLY_FIELDS = ['requestedCapabilities', 'allowedHosts', 'networkMode', 'webComponent', 'messaging', 'sharing', 'identity'];

export class StorePublishError extends Error {
  code: string;
  details?: string[];
  constructor(code: string, message: string, details?: string[]) {
    super(message);
    this.name = 'StorePublishError';
    this.code = code;
    if (details?.length) this.details = details;
  }
}
const fail = (code: string, message: string, details?: string[]): never => { throw new StorePublishError(code, message, details); };

export type StoreFileInput = { path: string; data?: string | Uint8Array; text?: string; base64?: string; bytes?: Uint8Array };
export type StoreFile = { path: string; bytes: Uint8Array };

export type StorePackage = {
  category: StoreCategory;
  id: string;
  name: string;
  version: string;
  description: string;
  integrity: string;
  files: StoreFile[];
  totalBytes: number;
  /** phone-mini-ui only. */
  surface?: 'floating' | 'inline';
  /** app-home-widget only. */
  size?: 's' | 'm' | 'l';
  /** phone-widget only. */
  widthPx?: number;
  heightPx?: number;
  /** The entry HTML (the three UI categories). */
  html?: string;
  icon?: string;
  /** mini-app only: the parsed nativekit.manifest.json. */
  appManifest?: Record<string, any>;
  warnings: string[];
};

export type StoreRegistryEntry = {
  category: StoreCategory;
  id: string;
  name: string;
  version: string;
  integrity: string;
  surface?: 'floating' | 'inline';
  publishedAt: string;
  updatedAt: string;
  publishedBy: 'user' | 'agent';
  history: Array<{ version: string; integrity: string; at: string; by: 'user' | 'agent' }>;
};
export type StoreRegistry = { version: 1; entries: Record<string, StoreRegistryEntry> };

export type StorePlan = {
  action: 'create' | 'update' | 'unchanged';
  category: StoreCategory;
  id: string;
  name: string;
  version: string;
  previousVersion?: string;
  target: string;
  takesOver?: string;
  warnings: string[];
};

// ---------------------------------------------------------------------------------------------
// Small helpers

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function b64ToBytes(value: string): Uint8Array {
  const clean = value.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32_768) binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 32_768, bytes.length)));
  return btoa(binary);
}

export function normalizeStorePath(value: unknown): string {
  const path = String(value ?? '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
  const parts = path.split('/');
  if (!path || parts.some((part) => !part || part === '.' || part === '..') || path.length > 240) fail('BAD_PATH', `Unsafe or empty file path: ${JSON.stringify(String(value ?? ''))}`);
  return path;
}

/** Files from the UI (data), the agent (text / base64) or a ZIP; strips one shared top folder. */
export function toStoreFiles(input: { files?: StoreFileInput[]; zip?: Uint8Array; zipBase64?: string }, limits = { maxFiles: 200, maxBytes: 8 * 1024 * 1024 }): StoreFile[] {
  let files: StoreFile[] = [];
  const zip = input.zip ?? (typeof input.zipBase64 === 'string' && input.zipBase64 ? b64ToBytes(input.zipBase64) : undefined);
  if (zip) {
    if (zip.byteLength > limits.maxBytes) fail('TOO_LARGE', `The ZIP is larger than ${limits.maxBytes} bytes`);
    let unpacked: Record<string, Uint8Array>;
    try { unpacked = unzipSync(zip); } catch (error) { return fail('BAD_ZIP', `The ZIP cannot be read: ${(error as Error)?.message ?? error}`); }
    files = Object.entries(unpacked).filter(([path]) => !path.endsWith('/') && !/(^|\/)(__MACOSX|\.DS_Store)/.test(path)).map(([path, bytes]) => ({ path: normalizeStorePath(path), bytes }));
  }
  for (const file of input.files ?? []) {
    if (!file || typeof file !== 'object') fail('BAD_FILE', 'Each file must be an object with a path');
    let bytes: Uint8Array;
    if (file.bytes instanceof Uint8Array) bytes = file.bytes;
    else if (file.data instanceof Uint8Array) bytes = file.data;
    else if (typeof file.base64 === 'string') { try { bytes = b64ToBytes(file.base64); } catch { return fail('BAD_FILE', `${file.path}: base64 is not valid`); } }
    else if (typeof file.text === 'string') bytes = encoder.encode(file.text);
    else if (typeof file.data === 'string') bytes = encoder.encode(file.data);
    else return fail('BAD_FILE', `${String(file.path)}: give text, base64 or data`);
    files.push({ path: normalizeStorePath(file.path), bytes });
  }
  if (!files.length) fail('NO_FILES', 'The package has no files');
  // One shared top folder (a zipped folder) is not part of the paths.
  const tops = new Set(files.map((file) => file.path.split('/')[0]));
  if (tops.size === 1 && files.every((file) => file.path.includes('/'))) {
    const top = [...tops][0];
    files = files.map((file) => ({ ...file, path: file.path.slice(top.length + 1) }));
  }
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (seen.has(file.path)) fail('DUPLICATE_PATH', `The package has ${file.path} twice`);
    seen.add(file.path);
    total += file.bytes.byteLength;
  }
  if (files.length > limits.maxFiles) fail('TOO_MANY_FILES', `The package has ${files.length} files; at most ${limits.maxFiles} are allowed`);
  if (total > limits.maxBytes) fail('TOO_LARGE', `The package is ${total} bytes; at most ${limits.maxBytes} are allowed`);
  return files;
}

export async function packageIntegrity(files: StoreFile[]): Promise<string> {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const parts: Uint8Array[] = [];
  for (const file of sorted) { parts.push(encoder.encode(`${file.path}\u0000${file.bytes.byteLength}\u0000`)); parts.push(file.bytes); }
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { joined.set(part, offset); offset += part.byteLength; }
  const digest = await crypto.subtle.digest('SHA-256', joined.buffer as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
}

/** -1, 0 or 1. Only major.minor.patch counts; a pre-release tag sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const pa = VERSION_RE.exec(a), pb = VERSION_RE.exec(b);
  if (!pa || !pb) return a === b ? 0 : a < b ? -1 : 1;
  for (let i = 1; i <= 3; i += 1) { const d = Number(pa[i]) - Number(pb[i]); if (d) return d < 0 ? -1 : 1; }
  const ra = a.slice(pa[1].length + pa[2].length + pa[3].length + 2), rb = b.slice(pb[1].length + pb[2].length + pb[3].length + 2);
  if (ra === rb) return 0;
  if (!ra) return 1;
  if (!rb) return -1;
  return ra < rb ? -1 : 1;
}

export function isStoreCategory(value: unknown): value is StoreCategory {
  return typeof value === 'string' && (STORE_CATEGORIES as readonly string[]).includes(value);
}

function parseJsonFile(files: Map<string, StoreFile>, name: string): Record<string, any> | undefined {
  const file = files.get(name);
  if (!file) return undefined;
  let value: unknown;
  try { value = JSON.parse(decoder.decode(file.bytes)); } catch (error) { return fail('BAD_MANIFEST', `${name} is not valid JSON: ${(error as Error)?.message ?? error}`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('BAD_MANIFEST', `${name} must be a JSON object`);
  return value as Record<string, any>;
}

/** References a self-contained widget HTML cannot load (the artifact CSP allows data:/blob: only). */
export function externalReferences(html: string): string[] {
  const found: string[] = [];
  const re = /<(script|img|link|iframe|source|video|audio)\b[^>]*?\s(src|href)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    const tag = match[1].toLowerCase();
    const value = (match[4] ?? match[5] ?? match[6] ?? '').trim();
    if (!value || /^(data:|blob:|#|about:blank)/i.test(value)) continue;
    if (tag === 'link' && !/rel\s*=\s*["']?(stylesheet|icon|preload|modulepreload)/i.test(match[0])) continue;
    found.push(`<${tag} ${match[2]}="${value.slice(0, 80)}">`);
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// Validation

export type ValidateOptions = {
  /** The category the user or agent is publishing to. The package must be that category. */
  category?: unknown;
  /** Fields for a nativekit.store.json when the package has none (a single HTML file). */
  manifest?: Record<string, unknown>;
  capabilities?: readonly string[];
  /** appIds that belong to the app itself (built-in pages, the host): a mini app may not take them. */
  reservedAppIds?: readonly string[];
};

export function detectCategory(files: StoreFile[]): StoreCategory | undefined {
  const map = new Map(files.map((file) => [file.path, file]));
  const store = parseJsonFile(map, STORE_MANIFEST_FILE);
  if (store && isStoreCategory(store.category)) return store.category;
  if (map.has(MINI_APP_MANIFEST_FILE)) return 'mini-app';
  return undefined;
}

export async function validateStorePackage(inputFiles: StoreFile[], options: ValidateOptions = {}): Promise<StorePackage> {
  let files = [...inputFiles];
  const declared = options.category;
  if (declared !== undefined && declared !== null && declared !== '' && !isStoreCategory(declared)) {
    fail('BAD_CATEGORY', `Unknown category "${String(declared)}". Use one of: ${STORE_CATEGORIES.join(', ')}.`);
  }
  let map = new Map(files.map((file) => [file.path, file]));
  // A single HTML file plus fields: write the store manifest for it.
  if (!map.has(STORE_MANIFEST_FILE) && !map.has(MINI_APP_MANIFEST_FILE) && options.manifest && typeof options.manifest === 'object') {
    const category = (options.manifest as any).category ?? declared;
    if (category === 'mini-app') fail('NO_MANIFEST', `A mini app needs its own ${MINI_APP_MANIFEST_FILE} in the package (id, name, version, entry).`);
    const htmlFiles = files.filter((file) => /\.html?$/i.test(file.path));
    const entry = (options.manifest as any).entry ?? (htmlFiles.length === 1 ? htmlFiles[0].path : undefined);
    files.push({ path: STORE_MANIFEST_FILE, bytes: encoder.encode(JSON.stringify({ ...options.manifest, category, ...(entry ? { entry } : {}) })) });
    map = new Map(files.map((file) => [file.path, file]));
  }
  const store = parseJsonFile(map, STORE_MANIFEST_FILE);
  const appManifest = parseJsonFile(map, MINI_APP_MANIFEST_FILE);
  if (store && store.category !== undefined && !isStoreCategory(store.category)) {
    fail('BAD_CATEGORY', `${STORE_MANIFEST_FILE} has unknown category "${String(store.category)}". Use one of: ${STORE_CATEGORIES.join(', ')}.`);
  }
  let detected: StoreCategory | undefined = store?.category ?? (appManifest ? 'mini-app' : undefined);
  if (!detected) {
    if (store) fail('NO_CATEGORY', `${STORE_MANIFEST_FILE} must say its "category": one of ${STORE_CATEGORIES.join(', ')}.`);
    fail('NO_MANIFEST', `The package has no ${STORE_MANIFEST_FILE} (widgets and mini UI) or ${MINI_APP_MANIFEST_FILE} (mini apps), so its category cannot be known.`);
  }
  if (store && appManifest && detected !== 'mini-app') {
    fail('CATEGORY_MISMATCH', `${STORE_MANIFEST_FILE} says "${detected}", but the package also has ${MINI_APP_MANIFEST_FILE}, which only a mini app has. Remove one of them.`);
  }
  if (detected === 'mini-app' && !appManifest) fail('NO_MANIFEST', `${STORE_MANIFEST_FILE} says "mini-app", but a mini app needs ${MINI_APP_MANIFEST_FILE} (id, name, version, entry).`);
  if (isStoreCategory(declared) && declared !== detected) {
    fail('CATEGORY_MISMATCH', `This package is a ${STORE_CATEGORY_LABEL[detected!]} (${detected}), not a ${STORE_CATEGORY_LABEL[declared]} (${declared}). Publish it under ${detected}, or change the package.`);
  }
  const category = detected!;
  return category === 'mini-app'
    ? validateMiniApp(files, map, appManifest!, store, options)
    : validateUiPackage(category, files, map, store!, options);
}

function requireVersion(value: unknown, file: string): string {
  const version = String(value ?? '');
  if (!VERSION_RE.test(version)) fail('BAD_VERSION', `${file}: "version" must look like 1.0.0 (major.minor.patch), got ${JSON.stringify(value ?? null)}`);
  return version;
}
function requireName(value: unknown, file: string): string {
  const name = String(value ?? '').trim();
  if (!name || name.length > 60) fail('BAD_NAME', `${file}: "name" must be 1-60 characters`);
  return name;
}

async function validateUiPackage(category: Exclude<StoreCategory, 'mini-app'>, files: StoreFile[], map: Map<string, StoreFile>, store: Record<string, any>, _options: ValidateOptions): Promise<StorePackage> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const id = String(store.id ?? '').toLowerCase();
  if (!ARTIFACT_ID_RE.test(id) || id.length > 40) fail('BAD_ID', `${STORE_MANIFEST_FILE}: "id" must be 1-40 lowercase letters, digits, - or _, starting with a letter (no dots), got ${JSON.stringify(store.id ?? null)}`);
  const name = requireName(store.name, STORE_MANIFEST_FILE);
  const version = requireVersion(store.version, STORE_MANIFEST_FILE);
  for (const [other, fields] of Object.entries(CATEGORY_FIELDS)) {
    if (other === category) continue;
    for (const field of fields) if (store[field] !== undefined) problems.push(`"${field}" belongs to ${other}, not ${category}`);
  }
  for (const field of MINI_APP_ONLY_FIELDS) if (store[field] !== undefined) problems.push(`"${field}" belongs to a mini app's ${MINI_APP_MANIFEST_FILE}, not a ${category}`);
  if (problems.length) fail('CATEGORY_MISMATCH', `${STORE_MANIFEST_FILE} has fields of another category`, problems);

  const entry = normalizeStorePath(store.entry ?? (map.has('widget.html') ? 'widget.html' : 'index.html'));
  const entryFile = map.get(entry);
  if (!entryFile || !/\.html?$/i.test(entry)) fail('NO_ENTRY', `The entry HTML file "${entry}" is not in the package`);
  for (const file of files) {
    if (file.path === STORE_MANIFEST_FILE || file.path === entry || WIDGET_EXTRA_FILES.has(file.path)) continue;
    problems.push(file.path);
  }
  if (problems.length) fail('EXTRA_FILES', `A ${category} is one self-contained HTML file (plus ${STORE_MANIFEST_FILE}, and optionally icon.png / icon.svg / README.md). Put CSS and JS inline and images as data: URLs. Extra files:`, problems);
  const html = decoder.decode(entryFile!.bytes);
  if (!html.trim()) fail('EMPTY_HTML', `${entry} is empty`);
  const refs = externalReferences(html);
  if (refs.length) fail('EXTERNAL_REFERENCES', `${entry} loads files or URLs that a published ${category} cannot reach (no network, no other files). Inline them:`, refs.slice(0, 10));

  const pkg: StorePackage = { category, id, name, version, description: String(store.description ?? '').slice(0, 500), integrity: await packageIntegrity(files), files, totalBytes: files.reduce((sum, file) => sum + file.bytes.byteLength, 0), html, warnings };
  const bytes = entryFile!.bytes.byteLength;
  if (category === 'app-home-widget') {
    const size = String(store.size ?? 'm');
    if (!['s', 'm', 'l'].includes(size)) fail('BAD_FIELD', `"size" must be s, m or l, got ${JSON.stringify(store.size)}`);
    pkg.size = size as 's' | 'm' | 'l';
    if (bytes > STORE_HTML_LIMITS['app-home-widget']) fail('TOO_LARGE', `An app home widget's HTML may be at most ${STORE_HTML_LIMITS['app-home-widget']} bytes; ${entry} is ${bytes}`);
    if (JSON.stringify({ html, storeId: id, storeVersion: version }).length > HOME_CONFIG_MAX) fail('TOO_LARGE', `${entry} is too large for a Home widget once stored (limit ${HOME_CONFIG_MAX} characters as JSON)`);
  } else if (category === 'phone-widget') {
    const dim = (key: string) => {
      const value = store[key] ?? 320;
      if (!Number.isInteger(value) || value < 64 || value > 1024) fail('BAD_FIELD', `"${key}" must be a whole number from 64 to 1024, got ${JSON.stringify(store[key])}`);
      return value as number;
    };
    pkg.widthPx = dim('widthPx');
    pkg.heightPx = dim('heightPx');
    if (bytes > STORE_HTML_LIMITS['phone-widget']) fail('TOO_LARGE', `A phone widget's HTML may be at most ${STORE_HTML_LIMITS['phone-widget']} bytes; ${entry} is ${bytes}`);
    if (/<(input|textarea|select)\b/i.test(html)) warnings.push('Android home screen widgets show a picture of the HTML: inputs and buttons inside it do not work.');
  } else {
    const surface = String(store.surface ?? 'floating') as 'floating' | 'inline';
    if (surface !== 'floating' && surface !== 'inline') fail('BAD_FIELD', `"surface" must be "floating" (phone overlay) or "inline" (in-app frame), got ${JSON.stringify(store.surface)}`);
    pkg.surface = surface;
    const max = STORE_HTML_LIMITS[surface];
    if (bytes > max) fail('TOO_LARGE', `A ${surface} mini UI's HTML may be at most ${max} bytes; ${entry} is ${bytes}`);
  }
  const icon = map.get('icon.png') ?? map.get('icon.svg');
  if (icon) {
    if (icon.bytes.byteLength > 64 * 1024) warnings.push('The icon is larger than 64 KB and was left out.');
    else pkg.icon = `data:${icon.path.endsWith('.svg') ? 'image/svg+xml' : 'image/png'};base64,${bytesToB64(icon.bytes)}`;
  }
  return pkg;
}

async function validateMiniApp(files: StoreFile[], map: Map<string, StoreFile>, manifest: Record<string, any>, store: Record<string, any> | undefined, options: ValidateOptions): Promise<StorePackage> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const id = String(manifest.id ?? '').toLowerCase();
  if (!manifest.id) fail('BAD_ID', `${MINI_APP_MANIFEST_FILE} must have an "id" (for example com.you.app). Without one, every upload would become a new app.`);
  if (!APP_ID_RE.test(id) || id.length > 120) fail('BAD_ID', `${MINI_APP_MANIFEST_FILE}: "id" must be lowercase, dotted or dashed (like com.you.app), got ${JSON.stringify(manifest.id)}`);
  if ((options.reservedAppIds ?? []).includes(id)) fail('ID_RESERVED', `The id ${id} belongs to a page of this app itself; a mini app may not use it`);
  const name = requireName(manifest.name, MINI_APP_MANIFEST_FILE);
  const version = requireVersion(manifest.version, MINI_APP_MANIFEST_FILE);
  if (store) {
    if (store.id !== undefined && String(store.id).toLowerCase() !== id) problems.push(`${STORE_MANIFEST_FILE} id "${store.id}" is not the manifest id "${id}"`);
    if (store.version !== undefined && String(store.version) !== version) problems.push(`${STORE_MANIFEST_FILE} version "${store.version}" is not the manifest version "${version}"`);
    for (const fields of Object.values(CATEGORY_FIELDS)) for (const field of fields) if (store[field] !== undefined) problems.push(`"${field}" is a widget / mini UI field, not a mini app field`);
  }
  const entry = normalizeStorePath(manifest.entry ?? 'index.html');
  if (!manifest.webComponent && (!map.has(entry) || !/\.html?$/i.test(entry))) problems.push(`entry "${entry}" is not an HTML file in the package`);
  const caps = manifest.requestedCapabilities ?? [];
  if (!Array.isArray(caps)) problems.push('"requestedCapabilities" must be a list');
  else if (options.capabilities) for (const cap of caps) if (!options.capabilities.includes(String(cap))) problems.push(`unknown capability "${cap}"`);
  const agent = parseJsonFile(map, AGENT_MANIFEST);
  if (agent) {
    if (String(agent.appId ?? '').toLowerCase() !== id) problems.push(`${AGENT_MANIFEST} appId "${agent.appId}" must equal the manifest id "${id}"`);
    if (!map.has('SKILL.md')) problems.push(`${AGENT_MANIFEST} needs a SKILL.md next to it`);
    if (agent.storage && Array.isArray(caps) && !caps.includes('filesystem')) problems.push(`${AGENT_MANIFEST} declares storage, so requestedCapabilities needs "filesystem"`);
  } else if (map.has('SKILL.md')) warnings.push(`SKILL.md is there but ${AGENT_MANIFEST} is not, so the agent gets no tools from this app.`);
  if (problems.length) fail('INVALID_PACKAGE', `The mini app package ${id} is not valid`, problems);
  return { category: 'mini-app', id, name, version, description: String(manifest.description ?? '').slice(0, 500), integrity: await packageIntegrity(files), files, totalBytes: files.reduce((sum, file) => sum + file.bytes.byteLength, 0), appManifest: manifest, warnings };
}

// ---------------------------------------------------------------------------------------------
// Registry and the publish plan

export function parseRegistry(json: string | null | undefined): StoreRegistry {
  try {
    const raw = JSON.parse(json || '');
    if (raw && raw.version === 1 && raw.entries && typeof raw.entries === 'object') return { version: 1, entries: { ...raw.entries } };
  } catch { /* fall through */ }
  return { version: 1, entries: {} };
}

/** What already holds this id outside the registry (published before the Store tracked it). */
export type ExistingTarget = { exists: boolean; version?: string; integrity?: string; name?: string };

export function targetLabel(pkg: Pick<StorePackage, 'category' | 'surface'>): string {
  if (pkg.category === 'app-home-widget') return 'the Home screen of this app';
  if (pkg.category === 'phone-widget') return 'the Android home screen (widget)';
  if (pkg.category === 'phone-mini-ui') return pkg.surface === 'inline' ? 'an in-app mini UI frame' : 'a floating overlay on the phone';
  return 'App Browser';
}

export function planPublish(registry: StoreRegistry, pkg: StorePackage, existing: ExistingTarget, options: { replaceExisting?: boolean } = {}): StorePlan {
  const warnings = [...pkg.warnings];
  const base = { category: pkg.category, id: pkg.id, name: pkg.name, version: pkg.version, target: targetLabel(pkg), warnings };
  const entry = registry.entries[pkg.id];
  if (entry && entry.category !== pkg.category) {
    fail('ID_COLLISION', `The id "${pkg.id}" is already used by a ${STORE_CATEGORY_LABEL[entry.category]} (${entry.name} ${entry.version}). Ids are unique across the Store: pick another id.`);
  }
  if (entry && entry.category === 'phone-mini-ui' && entry.surface && pkg.surface && entry.surface !== pkg.surface) {
    fail('SURFACE_CHANGED', `${pkg.id} was published as a ${entry.surface} mini UI; it cannot become ${pkg.surface}. Remove it first or use a new id.`);
  }
  // Same content under another id in the same category is a duplicate, not a new item.
  for (const other of Object.values(registry.entries)) {
    if (other.id !== pkg.id && other.category === pkg.category && other.integrity === pkg.integrity) {
      fail('DUPLICATE', `This exact package is already published as "${other.id}" (${other.name} ${other.version}). Update that one instead of publishing a copy.`);
    }
  }
  const previous = entry ? { version: entry.version, integrity: entry.integrity, name: entry.name } : existing.exists ? existing : undefined;
  if (!previous) return { action: 'create', ...base };
  if (!entry && existing.exists && !options.replaceExisting && (existing.name && existing.name !== pkg.name)) {
    fail('ID_TAKEN', `"${pkg.id}" is already used by "${existing.name}"${existing.version ? ` ${existing.version}` : ''}, which the Store did not publish. Pick another id, or publish again with replaceExisting to take it over.`);
  }
  const prevVersion = previous.version;
  if (prevVersion && previous.integrity && previous.integrity === pkg.integrity && prevVersion === pkg.version) {
    return { action: 'unchanged', ...base, previousVersion: prevVersion };
  }
  if (prevVersion && VERSION_RE.test(prevVersion)) {
    const cmp = compareVersions(pkg.version, prevVersion);
    if (cmp < 0) fail('VERSION_DOWNGRADE', `${pkg.id} ${prevVersion} is published; ${pkg.version} is older. Raise the version above ${prevVersion}.`);
    if (cmp === 0) {
      if (previous.integrity && previous.integrity !== pkg.integrity) fail('VERSION_NOT_BUMPED', `${pkg.id} ${prevVersion} is published with different content. Raise the version (for example to ${bump(prevVersion)}) to update it.`);
      if (!previous.integrity && !options.replaceExisting) fail('VERSION_NOT_BUMPED', `${pkg.id} ${prevVersion} is already there. Raise the version (for example to ${bump(prevVersion)}) to update it.`);
    }
  }
  return { action: 'update', ...base, previousVersion: prevVersion, ...(!entry ? { takesOver: existing.name ?? pkg.id } : {}) };
}

function bump(version: string): string {
  const m = VERSION_RE.exec(version);
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : '1.0.1';
}

export function recordPublish(registry: StoreRegistry, pkg: StorePackage, by: 'user' | 'agent', at: string): StoreRegistry {
  const prev = registry.entries[pkg.id];
  const history = [...(prev?.history ?? []), { version: pkg.version, integrity: pkg.integrity, at, by }].slice(-10);
  const entry: StoreRegistryEntry = {
    category: pkg.category, id: pkg.id, name: pkg.name, version: pkg.version, integrity: pkg.integrity,
    ...(pkg.surface ? { surface: pkg.surface } : {}),
    publishedAt: prev?.publishedAt ?? at, updatedAt: at, publishedBy: by, history,
  };
  return { version: 1, entries: { ...registry.entries, [pkg.id]: entry } };
}

// ---------------------------------------------------------------------------------------------
// Device-facing publisher

export type StoreKV = { get: () => string | null; set: (json: string) => void };
export type StoreApproval = (request: { title: string; summary: string; plan: StorePlan }) => Promise<boolean>;

export type StoreAppBrowser = {
  list: () => Promise<any[]>;
  install: (pkg: { files: Array<{ path: string; data: Uint8Array }>; manifest?: Record<string, any> }) => Promise<any>;
  remove: (appId: string) => Promise<unknown>;
  artifacts: {
    publish: (kind: string, input: Record<string, unknown>) => Promise<any>;
    list: (filter?: Record<string, unknown>) => Promise<any[]>;
    read: (input: Record<string, unknown>) => Promise<any>;
    remove: (input: Record<string, unknown>) => Promise<unknown>;
    activations: () => Promise<{ home?: any[]; floating?: any; miniUI?: any[] }>;
    requestPinHomeWidget: (input: Record<string, unknown>) => Promise<any>;
    showFloatingUI: (input: Record<string, unknown>) => Promise<any>;
  };
};

export type StorePublisherDeps = {
  appBrowser: StoreAppBrowser;
  home: HomeStore;
  registry: StoreKV;
  platform: () => string;
  widgetEnabled: () => boolean;
  /** Native widget configs (Record<kind, config>) for detection; optional. */
  widgetConfigs?: () => Promise<Record<string, any>>;
  checkFloatingPermission?: () => Promise<{ granted?: boolean }>;
  builtinPages?: () => Array<{ appId: string; name: string; page: string }>;
  capabilities?: readonly string[];
  reservedAppIds?: readonly string[];
  /** Asked before an agent publish or remove. Required for by:"agent". */
  approve?: StoreApproval;
  slotPrefix?: string;
  now?: () => Date;
};

export type StoreItem = {
  category: StoreCategory;
  id: string;
  name: string;
  version?: string;
  source: 'store' | 'host' | 'mini-app' | 'builtin' | 'native' | 'home';
  owner?: string;
  surface?: 'floating' | 'inline';
  kind?: string;
  status: string;
  published?: { by: 'user' | 'agent'; at: string; version: string };
  removable: boolean;
};

const ARTIFACT_KIND: Record<string, string> = { 'phone-widget': 'home-widget', floating: 'floating-ui', inline: 'mini-ui' };
const artifactKindOf = (pkg: { category: StoreCategory; surface?: string }) => (pkg.category === 'phone-widget' ? 'home-widget' : ARTIFACT_KIND[pkg.surface ?? 'floating']);

export function createStorePublisher(deps: StorePublisherDeps) {
  const now = deps.now ?? (() => new Date());
  const slotPrefix = deps.slotPrefix ?? 'nativekit-miniapp-slot-';
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => { const next = queue.then(task, task); queue = next.then(() => undefined, () => undefined); return next; };
  const readRegistry = () => parseRegistry(deps.registry.get());
  const readHome = (): HomeLayout => parseHomeLayout(deps.home.read());
  const homeIdOf = (id: string) => `${STORE_HOME_ID_PREFIX}${id}`;

  async function existingTarget(pkg: StorePackage): Promise<ExistingTarget> {
    if (pkg.category === 'app-home-widget') {
      const widget = readHome().widgets.find((w) => w.id === homeIdOf(pkg.id) || (w.type === 'html' && w.config?.storeId === pkg.id));
      return widget ? { exists: true, name: widget.title, version: typeof widget.config.storeVersion === 'string' ? widget.config.storeVersion : undefined } : { exists: false };
    }
    if (pkg.category === 'mini-app') {
      const app = (await deps.appBrowser.list()).find((item) => item?.id === pkg.id);
      return app ? { exists: true, name: app.manifest?.name ?? app.name, version: app.manifest?.version ?? app.version } : { exists: false };
    }
    try {
      const stored = await deps.appBrowser.artifacts.read({ sourceType: 'host', kind: artifactKindOf(pkg), artifactId: pkg.id });
      const record = stored?.record ?? stored;
      return { exists: true, name: record?.title, version: typeof record?.config?.storeVersion === 'string' ? record.config.storeVersion : undefined };
    } catch { return { exists: false }; }
  }

  async function check(input: { category?: unknown; files?: StoreFileInput[]; zip?: Uint8Array; zipBase64?: string; manifest?: Record<string, unknown>; replaceExisting?: boolean }) {
    const files = toStoreFiles(input);
    const pkg = await validateStorePackage(files, { category: input.category, manifest: input.manifest, capabilities: deps.capabilities, reservedAppIds: deps.reservedAppIds });
    const plan = planPublish(readRegistry(), pkg, await existingTarget(pkg), { replaceExisting: input.replaceExisting === true });
    return { pkg, plan };
  }

  function approvalSummary(pkg: StorePackage, plan: StorePlan): string {
    const lines = [
      `${STORE_CATEGORY_LABEL[pkg.category]}: ${pkg.name} (${pkg.id})`,
      plan.action === 'create' ? `New, version ${pkg.version}` : plan.action === 'update' ? `Update ${plan.previousVersion ?? '?'} -> ${pkg.version}` : `Same as the published ${pkg.version}`,
      `Goes to: ${plan.target}`,
      `${pkg.files.length} file(s), ${pkg.totalBytes} bytes`,
    ];
    if (plan.takesOver) lines.push(`Replaces "${plan.takesOver}", which the Store did not publish`);
    if (pkg.category === 'mini-app') {
      const caps = pkg.appManifest?.requestedCapabilities ?? [];
      lines.push(`Asks for: ${caps.length ? caps.join(', ') : 'no device capabilities'}`);
      const hosts = pkg.appManifest?.allowedHosts ?? [];
      if (hosts.length) lines.push(`Network: ${hosts.join(', ')}`);
    }
    if (pkg.description) lines.push(pkg.description);
    return lines.join('\n');
  }

  async function place(pkg: StorePackage, record: any, wantPlace: boolean): Promise<{ status: string; hint?: string }> {
    const android = deps.platform() === 'android' && deps.widgetEnabled();
    if (pkg.category === 'phone-widget') {
      if (!android) return { status: 'stored', hint: 'Phone widgets show on Android only. It is stored and will be offered there.' };
      const active = await deps.appBrowser.artifacts.activations().catch(() => ({ home: [] as any[] }));
      if ((active.home ?? []).some((slot: any) => slot?.sourceType === 'host' && slot?.artifactId === pkg.id)) return { status: 'refreshed', hint: 'The widget already on the home screen now shows this version.' };
      if (!wantPlace) return { status: 'stored', hint: 'Use Add to home screen in the Store to place it.' };
      try {
        const pin = await deps.appBrowser.artifacts.requestPinHomeWidget({ sourceType: 'host', artifactId: pkg.id });
        return pin?.requested === false || pin?.supported === false
          ? { status: 'pin-unavailable', hint: pin?.hint ?? 'The launcher did not show the add prompt. Long-press the home screen, open Widgets and add the app\'s widget.' }
          : { status: 'pin-requested', hint: 'Tap Add in the launcher prompt to put it on the home screen.' };
      } catch (error) { return { status: 'stored', hint: `Stored, but it could not be placed: ${(error as Error)?.message ?? error}` }; }
    }
    if (pkg.category === 'phone-mini-ui') {
      if (pkg.surface === 'inline') return { status: 'stored', hint: 'Open it from Store > Mini UI (Mount).' };
      if (!android) return { status: 'stored', hint: 'Floating overlays show on Android only.' };
      const active = await deps.appBrowser.artifacts.activations().catch(() => ({ floating: null as any }));
      if (active.floating?.sourceType === 'host' && active.floating?.artifactId === pkg.id) return { status: 'refreshed', hint: 'The overlay on screen now shows this version.' };
      if (!wantPlace) return { status: 'stored', hint: 'Use Show in Store > Floating UI to open it.' };
      const permission = await deps.checkFloatingPermission?.().catch(() => ({ granted: false }));
      if (permission && permission.granted === false) return { status: 'needs-overlay-permission', hint: 'Allow "Display over other apps" for this app, then tap Show in Store > Floating UI.' };
      try { await deps.appBrowser.artifacts.showFloatingUI({ sourceType: 'host', artifactId: pkg.id }); return { status: 'shown' }; }
      catch (error) { return { status: 'stored', hint: `Stored, but the overlay could not open: ${(error as Error)?.message ?? error}` }; }
    }
    if (pkg.category === 'mini-app') {
      const enabled = record?.policy?.enabled !== false;
      return enabled ? { status: 'installed' } : { status: 'needs-enable', hint: 'The package changed, so App Browser turned it off for review. Turn it on in Store > Apps.' };
    }
    return { status: 'on-home', hint: 'It is on the Home screen now.' };
  }

  /** Confirms the item is really where it was put; throws when it is not. */
  async function verify(pkg: StorePackage): Promise<void> {
    if (pkg.category === 'app-home-widget') {
      const widget = readHome().widgets.find((w) => w.id === homeIdOf(pkg.id));
      if (!widget || widget.config.storeVersion !== pkg.version || widget.config.html !== pkg.html) fail('NOT_PLACED', `${pkg.id} was written but is not on Home as ${pkg.version}`);
      return;
    }
    if (pkg.category === 'mini-app') {
      const app = (await deps.appBrowser.list()).find((item) => item?.id === pkg.id);
      if (!app || (app.manifest?.version ?? app.version) !== pkg.version) fail('NOT_PLACED', `${pkg.id} ${pkg.version} is not in App Browser after the install`);
      return;
    }
    const stored = await deps.appBrowser.artifacts.read({ sourceType: 'host', kind: artifactKindOf(pkg), artifactId: pkg.id });
    if (typeof stored?.html === 'string' && stored.html !== pkg.html) fail('NOT_PLACED', `${pkg.id} was stored but reads back different HTML`);
  }

  async function apply(pkg: StorePackage, by: 'user' | 'agent'): Promise<any> {
    if (pkg.category === 'app-home-widget') {
      const layout = readHome();
      const id = homeIdOf(pkg.id);
      const index = layout.widgets.findIndex((w) => w.id === id || (w.type === 'html' && w.config?.storeId === pkg.id));
      const widget = normalizeWidget({ id, type: 'html', size: pkg.size, title: pkg.name, config: { html: pkg.html, storeId: pkg.id, storeVersion: pkg.version } });
      const widgets = [...layout.widgets];
      if (index >= 0) widgets[index] = { ...widget, ...(layout.widgets[index].accent ? { accent: layout.widgets[index].accent } : {}) };
      else {
        if (widgets.length >= HOME_MAX_WIDGETS) fail('HOME_FULL', `Home already has ${HOME_MAX_WIDGETS} widgets; remove one first`);
        widgets.push(widget);
      }
      deps.home.write(JSON.stringify({ ...layout, widgets, updatedAt: now().getTime(), updatedBy: by === 'agent' ? 'agent' : 'user' }));
      return widget;
    }
    if (pkg.category === 'mini-app') {
      return deps.appBrowser.install({ files: pkg.files.map((file) => ({ path: file.path, data: file.bytes })) });
    }
    const config: Record<string, unknown> = { storeVersion: pkg.version, storeIntegrity: pkg.integrity };
    if (pkg.category === 'phone-widget') { config.widthPx = pkg.widthPx; config.heightPx = pkg.heightPx; }
    return deps.appBrowser.artifacts.publish(artifactKindOf(pkg), { id: pkg.id, title: pkg.name, description: pkg.description, html: pkg.html, config, ...(pkg.icon ? { icon: pkg.icon } : {}) });
  }

  async function publish(input: { category?: unknown; files?: StoreFileInput[]; zip?: Uint8Array; zipBase64?: string; manifest?: Record<string, unknown>; replaceExisting?: boolean; place?: boolean; by?: 'user' | 'agent' }) {
    const by = input.by === 'agent' ? 'agent' : 'user';
    if (by === 'agent' && !deps.approve) fail('NO_APPROVAL', 'Agent publishing needs the user\'s approval, and no approval screen is available here');
    return serial(async () => {
      const { pkg, plan } = await check(input);
      if (plan.action === 'unchanged') return { ok: true, ...plan, placement: { status: 'unchanged', hint: `${pkg.id} ${pkg.version} is already published with exactly this content.` } };
      if (by === 'agent') {
        const allowed = await deps.approve!({ title: `Publish to ${STORE_CATEGORY_LABEL[pkg.category]}?`, summary: approvalSummary(pkg, plan), plan });
        if (!allowed) fail('DENIED', 'The user did not approve this publish. Nothing was changed.');
      }
      const record = await apply(pkg, by);
      await verify(pkg);
      deps.registry.set(JSON.stringify(recordPublish(readRegistry(), pkg, by, now().toISOString())));
      const placement = await place(pkg, record, input.place !== false);
      return { ok: true, ...plan, integrity: pkg.integrity, placement };
    });
  }

  async function remove(input: { category?: unknown; id?: unknown; by?: 'user' | 'agent' }) {
    const by = input.by === 'agent' ? 'agent' : 'user';
    const id = String(input.id ?? '').toLowerCase();
    return serial(async () => {
      const registry = readRegistry();
      const entry = registry.entries[id];
      if (!entry) fail('NOT_FOUND', `The Store did not publish anything with the id "${id}". Items from other sources are removed where they live (Home edit mode, Store > Apps / artifacts).`);
      if (input.category !== undefined && entry!.category !== input.category) fail('CATEGORY_MISMATCH', `"${id}" is a ${entry!.category}, not a ${String(input.category)}`);
      if (by === 'agent') {
        if (!deps.approve) fail('NO_APPROVAL', 'Agent removal needs the user\'s approval, and no approval screen is available here');
        const plan: StorePlan = { action: 'update', category: entry!.category, id, name: entry!.name, version: entry!.version, target: targetLabel(entry!), warnings: [] };
        if (!(await deps.approve!({ title: `Remove from ${STORE_CATEGORY_LABEL[entry!.category]}?`, summary: `${entry!.name} (${id}) ${entry!.version}\nFrom: ${plan.target}${entry!.category === 'mini-app' ? '\nIts data on this device is deleted too.' : ''}`, plan }))) fail('DENIED', 'The user did not approve this removal. Nothing was changed.');
      }
      if (entry!.category === 'app-home-widget') {
        const layout = readHome();
        deps.home.write(JSON.stringify({ ...layout, widgets: layout.widgets.filter((w) => w.id !== homeIdOf(id) && w.config?.storeId !== id), updatedAt: now().getTime(), updatedBy: by }));
      } else if (entry!.category === 'mini-app') {
        await deps.appBrowser.remove(id).catch((error: any) => { if (!/not found/i.test(String(error?.message ?? error))) throw error; });
      } else {
        await deps.appBrowser.artifacts.remove({ sourceType: 'host', kind: artifactKindOf(entry!), artifactId: id }).catch((error: any) => { if (!/not found/i.test(String(error?.message ?? error))) throw error; });
      }
      const entries = { ...registry.entries };
      delete entries[id];
      deps.registry.set(JSON.stringify({ version: 1, entries }));
      return { ok: true, removed: id, category: entry!.category };
    });
  }

  /** Everything the four categories hold right now, from every source, with what could not be read. */
  async function catalog() {
    const registry = readRegistry();
    const items: StoreItem[] = [];
    const problems: string[] = [];
    const pub = (id: string, category: StoreCategory) => {
      const entry = registry.entries[id];
      return entry && entry.category === category ? { by: entry.publishedBy, at: entry.updatedAt, version: entry.version } : undefined;
    };
    const seen = new Set<string>();

    // App home widgets: every widget on the app's Home.
    try {
      for (const w of readHome().widgets) {
        const storeId = typeof w.config?.storeId === 'string' ? w.config.storeId : undefined;
        const published = storeId ? pub(storeId, 'app-home-widget') : undefined;
        if (storeId) seen.add(`app-home-widget:${storeId}`);
        items.push({ category: 'app-home-widget', id: storeId ?? w.id, name: w.title ?? w.type, version: typeof w.config?.storeVersion === 'string' ? w.config.storeVersion : undefined, source: published ? 'store' : 'home', kind: w.type, status: `on Home (${w.size})`, ...(published ? { published } : {}), removable: !!published });
      }
    } catch (error) { problems.push(`Home widgets: ${(error as Error)?.message ?? error}`); }

    // Mini apps: App Browser packages plus the app's own pages that offer agent tools.
    let apps: any[] = [];
    try { apps = await deps.appBrowser.list(); } catch (error) { problems.push(`App Browser: ${(error as Error)?.message ?? error}`); }
    for (const app of apps) {
      const published = pub(app.id, 'mini-app');
      seen.add(`mini-app:${app.id}`);
      items.push({ category: 'mini-app', id: app.id, name: app.manifest?.name ?? app.id, version: app.manifest?.version, source: published ? 'store' : 'mini-app', status: app.policy?.enabled === false ? 'installed, turned off' : 'installed', ...(published ? { published } : {}), removable: !!published });
    }
    for (const page of deps.builtinPages?.() ?? []) {
      items.push({ category: 'mini-app', id: page.appId, name: page.name, source: 'builtin', status: `built into the app (${page.page})`, removable: false });
    }

    // UI artifacts: one owner at a time, so one unreadable owner hides nothing else.
    const owners: Array<{ filter: Record<string, unknown>; label: string }> = [{ filter: { sourceType: 'host' }, label: HOST_OWNER_ID }, ...apps.map((app) => ({ filter: { sourceType: 'mini-app', appId: app.id }, label: app.id }))];
    let activations: { home?: any[]; floating?: any; miniUI?: any[] } = {};
    try { activations = await deps.appBrowser.artifacts.activations(); } catch { /* not Android, or widgets off */ }
    const settled = await Promise.allSettled(owners.map((owner) => deps.appBrowser.artifacts.list(owner.filter)));
    settled.forEach((result, index) => {
      if (result.status === 'rejected') { problems.push(`Artifacts of ${owners[index].label}: ${(result.reason as Error)?.message ?? result.reason}`); return; }
      for (const rec of result.value ?? []) {
        const ownerType = rec.source?.type ?? rec.sourceType ?? 'host';
        const ownerId = rec.source?.id ?? rec.sourceId ?? rec.appId ?? HOST_OWNER_ID;
        const isHost = ownerType === 'host';
        if (rec.kind === 'home-widget') {
          const active = (activations.home ?? []).some((slot: any) => slot?.sourceType === ownerType && (slot?.sourceId === ownerId || isHost) && slot?.artifactId === rec.id);
          const published = isHost ? pub(rec.id, 'phone-widget') : undefined;
          if (published) seen.add(`phone-widget:${rec.id}`);
          items.push({ category: 'phone-widget', id: rec.id, name: rec.title ?? rec.id, version: rec.config?.storeVersion, source: published ? 'store' : isHost ? 'host' : 'mini-app', owner: ownerId, kind: rec.kind, status: active ? 'on the home screen' : 'stored, not placed', ...(published ? { published } : {}), removable: !!published });
        } else if (rec.kind === 'floating-ui' || rec.kind === 'mini-ui') {
          const surface = rec.kind === 'floating-ui' ? 'floating' : 'inline';
          const shown = surface === 'floating' ? activations.floating?.artifactId === rec.id && activations.floating?.sourceType === ownerType : (activations.miniUI ?? []).some((m: any) => m?.artifactId === rec.id && m?.sourceType === ownerType);
          const published = isHost ? pub(rec.id, 'phone-mini-ui') : undefined;
          if (published) seen.add(`phone-mini-ui:${rec.id}`);
          items.push({ category: 'phone-mini-ui', id: rec.id, name: rec.title ?? rec.id, version: rec.config?.storeVersion, source: published ? 'store' : isHost ? 'host' : 'mini-app', owner: ownerId, surface, kind: rec.kind, status: shown ? (surface === 'floating' ? 'showing' : 'mounted') : 'stored', ...(published ? { published } : {}), removable: !!published });
        }
      }
    });

    // Phone widgets the APK itself declares (app.config.json widget kinds), not Store artifacts.
    if (deps.widgetConfigs && deps.platform() === 'android' && deps.widgetEnabled()) {
      try {
        for (const [kind, config] of Object.entries(await deps.widgetConfigs())) {
          if (kind === 'floating' || kind.startsWith(slotPrefix)) continue;
          items.push({ category: 'phone-widget', id: kind, name: config?.title || kind, source: 'native', kind, status: 'built into the app', removable: false });
        }
      } catch (error) { problems.push(`Native widgets: ${(error as Error)?.message ?? error}`); }
    }

    // Store entries whose item is gone (removed by hand) are shown, not hidden.
    for (const entry of Object.values(registry.entries)) {
      if (seen.has(`${entry.category}:${entry.id}`)) continue;
      if (problems.length && entry.category !== 'app-home-widget') continue; // the source may just be unreadable
      items.push({ category: entry.category, id: entry.id, name: entry.name, version: entry.version, source: 'store', ...(entry.surface ? { surface: entry.surface } : {}), status: 'missing: published, but no longer there', published: { by: entry.publishedBy, at: entry.updatedAt, version: entry.version }, removable: true });
    }

    const counts = Object.fromEntries(STORE_CATEGORIES.map((c) => [c, items.filter((item) => item.category === c).length])) as Record<StoreCategory, number>;
    return { categories: STORE_CATEGORIES.map((id) => ({ id, label: STORE_CATEGORY_LABEL[id], count: counts[id] })), items, ...(problems.length ? { problems } : {}) };
  }

  return Object.freeze({
    categories: STORE_CATEGORIES,
    labels: STORE_CATEGORY_LABEL,
    catalog,
    check: async (input: Parameters<typeof check>[0]) => { const { pkg, plan } = await check(input); return { ok: true, ...plan, files: pkg.files.map((f) => f.path), bytes: pkg.totalBytes }; },
    publish,
    remove,
    registry: () => readRegistry(),
  });
}

export type StorePublisher = ReturnType<typeof createStorePublisher>;

/** Turns a thrown error into the shape the agent tools and the Store page show. */
export function storeErrorResult(error: unknown): { ok: false; code: string; error: string; details?: string[] } {
  const e = error as any;
  return { ok: false, code: e?.code && typeof e.code === 'string' ? e.code : 'PUBLISH_FAILED', error: String(e?.message ?? error), ...(Array.isArray(e?.details) ? { details: e.details } : {}) };
}
